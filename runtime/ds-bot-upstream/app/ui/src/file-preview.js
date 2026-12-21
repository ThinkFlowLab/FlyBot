// Multi-format document previewer for the workspace right panel:
// Markdown, virtualized code/text with line numbers and word-wrap toggle, CSV/TSV
// spreadsheet tables, Excel/ODS/SQLite grids, rich Office/OpenDocument/RTF/EPUB
// documents, PPTX/ODP slide decks, Jupyter notebooks, EML emails, interactive
// ZIP/TAR archive browser, live font specimen, structured JSON/JSONL views,
// zoomable images & SVG, zoomable PDF (base64 & streamed), strictly sandboxed
// HTML, Hex+ASCII binary inspector, and live reload / auto-refresh controls.
import { createElement as h, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { fileSizeText, MarkdownText, writeClipboard } from '../../../ds-bot/src/client/dsh-primitives.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { CheckIcon, CopyIcon, DotsIcon, DownloadIcon, FileIcon, FolderIcon } from '../../../ds-bot/src/client/icons.js'
import { stepMenuFocus, useLinger, useViewport, viewBottom } from '../../../ds-bot/src/client/motion.js'
import { ESCAPE_PRIORITY, useEscape } from '../../../ds-bot/src/client/overlay-hooks.js'
import { STORAGE } from '../../../ds-bot/src/client/storage.js'
import { MiddleEllipsis, Switch } from '../../../ds-bot/src/client/ui/controls.js'
import { PopoverMenu, useAnchoredMenu } from '../../../ds-bot/src/client/ui/popover.js'
import { renderTokenList, useHighlightedLines } from './code-highlight.js'
import {
  ArchivePreview,
  BinaryInspectorPreview,
  DocumentPreview,
  EmailPreview,
  FontPreview,
  JsonTreePreview,
  JsonlTablePreview,
  NotebookPreview,
  PresentationPreview,
  parseJsonlTable,
  tryParseJsonPreview,
} from './file-preview-renderers.js'
import { prepareHtmlPreview } from './html-preview.js'

const MAX_TABLE_ROWS = 500
const MAX_TABLE_COLS = 64
const CODE_LINE_HEIGHT = 19
const CODE_VIRTUAL_THRESHOLD = 200
const CODE_OVERSCAN = 24
const DEFAULT_VIEWPORT_HEIGHT = 600
const DEFAULT_VIEWPORT_WIDTH = 420
const WRAP_STORAGE_KEY = STORAGE.previewWrap
const IMAGE_ZOOM_STEPS = [25, 50, 75, 100, 125, 150, 200, 300, 400]
const PDF_ZOOM_STEPS = [50, 75, 100, 125, 150, 200, 300]

const WrapIcon = () => h('svg', {
  width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor',
  strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
},
h('path', { d: 'M3.5 5.5h13' }),
h('path', { d: 'M3.5 10h10a2.5 2.5 0 0 1 0 5H10' }),
h('path', { d: 'M12 13l-2 2 2 2' }),
h('path', { d: 'M3.5 14.5h3.5' }))

const MinusIcon = () => h('svg', {
  width: 14, height: 14, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor',
  strokeWidth: 1.7, strokeLinecap: 'round', 'aria-hidden': true,
}, h('path', { d: 'M4.5 10h11' }))

const PlusSmallIcon = () => h('svg', {
  width: 14, height: 14, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor',
  strokeWidth: 1.7, strokeLinecap: 'round', 'aria-hidden': true,
}, h('path', { d: 'M10 4.5v11M4.5 10h11' }))

const AudioIcon = () => h('svg', {
  width: 18, height: 18, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor',
  strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
},
h('path', { d: 'M8 14.5V5.5l8-1.5v9' }),
h('circle', { cx: 6, cy: 14.5, r: 2 }),
h('circle', { cx: 14, cy: 13, r: 2 }))

export function formatMediaDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return ''
  const total = Math.floor(seconds)
  const hrs = Math.floor(total / 3600)
  const mins = Math.floor((total % 3600) / 60)
  const secs = total % 60
  const pad = n => String(n).padStart(2, '0')
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${mins}:${pad(secs)}`
}

const RefreshSmallIcon = () => h('svg', {
  width: 14, height: 14, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor',
  strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
}, h('path', { d: 'M15.5 10a5.5 5.5 0 1 1-1.6-3.9' }), h('path', { d: 'M15.5 3.5v3.5H12' }))

const OpenExternalSmallIcon = () => h('svg', {
  width: 14, height: 14, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor',
  strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
}, h('path', { d: 'M11 4h5v5' }), h('path', { d: 'M16 4l-7 7' }), h('path', { d: 'M15 11.5V15a1.5 1.5 0 0 1-1.5 1.5h-8A1.5 1.5 0 0 1 4 15V6.5A1.5 1.5 0 0 1 5.5 5H9' }))

/**
 * Resolves a relative link target (e.g. `./guide.md`, `../README.md`, `sub/a.js`)
 * against the previewed document's directory (`dirname(entry.path)`).
 * Absolute POSIX, Windows drive, and home-relative (`~/...`) paths are returned unchanged.
 * When `confineToBase` is true (outside-workspace previews), relative links that climb
 * above `baseDir` stay relative (`../...`) instead of becoming unrooted absolute paths,
 * preserving the Host's relative-traversal refusal.
 */
export function resolveRelativePreviewPath(targetPath, baseDir = '', { confineToBase = false } = {}) {
  if (typeof targetPath !== 'string') return ''
  const norm = targetPath.trim().replace(/\\/g, '/')
  if (norm === '') return ''
  if (norm.startsWith('~/') || norm.startsWith('/') || /^[A-Za-z]:\//.test(norm)) return norm
  const rawBase = typeof baseDir === 'string' ? baseDir.trim().replace(/\\/g, '/') : ''
  const driveMatch = /^([A-Za-z]:)(?:\/|$)/.exec(rawBase)
  const rootPrefix = driveMatch ? `${driveMatch[1]}/` : (rawBase.startsWith('/') ? '/' : '')
  const baseBody = driveMatch
    ? rawBase.slice(driveMatch[1].length).replace(/^\/+|\/+$/g, '')
    : rawBase.replace(/^\/+|\/+$/g, '')
  if (confineToBase && rootPrefix !== '') {
    const relOut = []
    let escaped = false
    for (const part of norm.split('/')) {
      if (part === '' || part === '.') continue
      if (part === '..') {
        if (relOut.length > 0 && relOut.at(-1) !== '..') relOut.pop()
        else {
          escaped = true
          relOut.push('..')
        }
      } else {
        relOut.push(part)
      }
    }
    if (escaped) return relOut.join('/')
    const baseParts = baseBody ? baseBody.split('/').filter(Boolean) : []
    return `${rootPrefix}${[...baseParts, ...relOut].join('/')}`
  }
  const combined = baseBody ? `${baseBody}/${norm}` : norm
  const out = []
  for (const part of combined.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (out.length > 0 && out.at(-1) !== '..') out.pop()
      else if (rootPrefix === '') out.push('..')
    } else {
      out.push(part)
    }
  }
  return rootPrefix ? `${rootPrefix}${out.join('/')}` : out.join('/')
}

/**
 * Shared dropdown menu for choosing an installed external editor/terminal.
 */
export function OpenInAppMenu({ open, anchorRef, apps, defaultAppId, onSelect, onClose }) {
  const [shown, leaving] = useLinger(open, 120)
  const menuRef = useRef(null)
  const [place, setPlace] = useState({ left: 16, top: 16, maxHeight: 320 })
  const tick = useViewport(shown)

  useEscape(onClose, open, { priority: ESCAPE_PRIORITY.MENU })

  useEffect(() => {
    if (!open || typeof document === 'undefined') return undefined
    const down = (event) => {
      if (menuRef.current?.contains?.(event.target)) return
      if (anchorRef?.current?.contains?.(event.target)) return
      onClose()
    }
    const key = (event) => {
      if (event.key === 'Tab') { onClose(); return }
      if (stepMenuFocus(menuRef.current, event)) event.preventDefault()
    }
    document.addEventListener?.('pointerdown', down, true)
    document.addEventListener?.('keydown', key)
    return () => {
      document.removeEventListener?.('pointerdown', down, true)
      document.removeEventListener?.('keydown', key)
    }
  }, [open, anchorRef, onClose])

  useEffect(() => {
    if (!open) return undefined
    const raf = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame(() => { menuRef.current?.querySelector?.('[role="menuitem"]')?.focus?.() })
      : null
    return () => {
      if (raf !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf)
      anchorRef?.current?.focus?.()
    }
  }, [open, anchorRef])

  useLayoutEffect(() => {
    if (!shown) return
    const trigger = anchorRef?.current?.getBoundingClientRect?.()
    const box = menuRef.current?.getBoundingClientRect?.()
    const vw = typeof window !== 'undefined' ? window.innerWidth : 800
    const vh = viewBottom()
    const width = box?.width || 196
    const rawHeight = box?.height || Math.min(320, Math.max(44, apps.length * 34 + 12))
    const margin = 8
    const anchorRight = trigger?.right ?? (vw - margin)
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
    const left = Math.max(margin, Math.min(anchorRight - width, vw - width - margin))
    setPlace({ left, top, maxHeight })
  }, [shown, anchorRef, apps.length, tick])

  if (!shown || apps.length === 0) return null

  const node = h('div', {
    ref: menuRef,
    className: 'bt-menu dsb-ft-openapp-menu',
    role: 'menu',
    'aria-label': t('Open in app'),
    'data-leaving': leaving ? '' : undefined,
    style: place,
  },
  apps.map(app => h('button', {
    key: app.id,
    type: 'button',
    role: 'menuitem',
    className: 'bt-menu-item',
    'data-app-id': app.id,
    onClick: () => onSelect(app.id),
  },
  h('span', { className: 'dsb-ft-openapp-item-name' }, app.name),
  app.id === defaultAppId ? h(CheckIcon) : null)))

  const target = typeof document !== 'undefined' && document?.body ? document.body : null
  return target ? createPortal(node, target) : node
}

/**
 * Converts a non-PNG image Blob (e.g. JPEG/WebP) to `image/png` via an offscreen
 * `<canvas>` so browser `navigator.clipboard.write` accepts it reliably.
 */
export async function convertImageBlobToPng(blob) {
  if (!blob) return null
  if (blob.type === 'image/png') return blob
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') return blob
  let source = null
  let bitmap = null
  let objectUrl = null
  try {
    let width = 0
    let height = 0
    if (typeof globalThis.createImageBitmap === 'function') {
      bitmap = await globalThis.createImageBitmap(blob)
      source = bitmap
      width = bitmap.width
      height = bitmap.height
    } else if (typeof Image === 'function' && typeof URL?.createObjectURL === 'function') {
      objectUrl = URL.createObjectURL(blob)
      source = await new Promise((resolveImg, rejectImg) => {
        const img = new Image()
        img.onload = () => resolveImg(img)
        img.onerror = err => rejectImg(err)
        img.src = objectUrl
      })
      width = source.naturalWidth || source.width
      height = source.naturalHeight || source.height
    } else {
      return blob
    }
    if (!(width > 0 && height > 0)) return blob
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx2d = canvas.getContext?.('2d')
    if (!ctx2d) return blob
    ctx2d.drawImage(source, 0, 0)
    const pngBlob = await new Promise((resolveBlob) => {
      if (typeof canvas.toBlob === 'function') {
        canvas.toBlob(result => resolveBlob(result), 'image/png')
      } else {
        resolveBlob(null)
      }
    })
    return pngBlob || blob
  } finally {
    bitmap?.close?.()
    if (objectUrl && typeof URL?.revokeObjectURL === 'function') URL.revokeObjectURL(objectUrl)
  }
}

function readSavedWrap() {
  try { return globalThis.localStorage?.getItem(WRAP_STORAGE_KEY) === '1' } catch { return false }
}

function writeSavedWrap(value) {
  try { globalThis.localStorage?.setItem(WRAP_STORAGE_KEY, value ? '1' : '0') } catch { /* ignore storage errors */ }
}

/**
 * Parses RFC 4180 CSV or TSV text into bounded rows for table rendering.
 * @param {string} text
 * @param {string} [delimiter=',']
 * @param {number} [maxRows=500]
 * @returns {{ headers: string[], rows: string[][], truncatedRows: boolean }}
 */
export function parseDelimitedTable(text, delimiter = ',', maxRows = MAX_TABLE_ROWS) {
  const src = typeof text === 'string' ? text.replace(/^\uFEFF/, '') : ''
  if (src === '') return { headers: [], rows: [], truncatedRows: false }
  const parsed = []
  let row = []
  let field = ''
  let inQuotes = false
  let hasRecordContent = false
  let truncatedRows = false
  const pushRow = () => {
    if (parsed.length > maxRows) {
      truncatedRows = true
      return false
    }
    parsed.push(row)
    row = []
    field = ''
    hasRecordContent = false
    return true
  }
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"'
          i += 1
        } else {
          inQuotes = false
        }
      } else {
        field += ch
      }
      continue
    }
    if (ch === '"' && field === '') {
      inQuotes = true
      hasRecordContent = true
      continue
    }
    if (ch === delimiter) {
      hasRecordContent = true
      if (row.length < MAX_TABLE_COLS) row.push(field)
      field = ''
      continue
    }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && src[i + 1] === '\n') i += 1
      if (hasRecordContent || row.length > 0 || field !== '') {
        if (row.length < MAX_TABLE_COLS) row.push(field)
        if (!pushRow()) break
      }
      continue
    }
    hasRecordContent = true
    field += ch
  }
  if (!truncatedRows && (hasRecordContent || row.length > 0 || field !== '')) {
    if (row.length < MAX_TABLE_COLS) row.push(field)
    pushRow()
  }
  if (parsed.length === 0) return { headers: [], rows: [], truncatedRows: false }
  const headers = parsed[0]
  const rows = parsed.slice(1, maxRows + 1)
  return { headers, rows, truncatedRows }
}

function decodeBase64Bytes(base64) {
  if (typeof base64 !== 'string' || base64 === '') return null
  try {
    if (typeof Uint8Array.fromBase64 === 'function') {
      return Uint8Array.fromBase64(base64)
    }
    if (typeof globalThis.atob !== 'function') return null
    const binary = globalThis.atob(base64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
    return bytes
  } catch {
    return null
  }
}

function base64ToBlobUrl(base64, mime) {
  if (!base64 || typeof URL?.createObjectURL !== 'function') return null
  const bytes = decodeBase64Bytes(base64)
  if (!bytes) return null
  try {
    return URL.createObjectURL(new Blob([bytes], { type: mime }))
  } catch {
    return null
  }
}

function useBlobUrl(base64, mime) {
  const [url, setUrl] = useState(null)
  useEffect(() => {
    const next = base64ToBlobUrl(base64, mime)
    setUrl(next)
    return () => {
      if (next && typeof URL?.revokeObjectURL === 'function') URL.revokeObjectURL(next)
    }
  }, [base64, mime])
  return url
}

function findOffsetIndex(offsets, y) {
  let lo = 0
  let hi = offsets.length - 2
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (offsets[mid + 1] <= y) lo = mid + 1
    else hi = mid
  }
  return lo
}

/**
 * Computes the visible line slice and top/bottom spacer heights for virtualized code rendering.
 * Always clamps `scrollTop` into `[0, maxScroll]` and guarantees `0 <= start <= end <= lineCount`
 * so shrinking content (e.g. turning word wrap off or reloading a shorter file) never blanks the view.
 */
export function computeCodeWindow({
  lineCount,
  scrollTop = 0,
  viewportHeight = DEFAULT_VIEWPORT_HEIGHT,
  lineHeight = CODE_LINE_HEIGHT,
  overscan = CODE_OVERSCAN,
  offsets = null,
}) {
  if (lineCount <= 0) return { start: 0, end: 0, topPad: 0, bottomPad: 0, totalHeight: 0 }
  const vh = viewportHeight > 0 ? viewportHeight : DEFAULT_VIEWPORT_HEIGHT
  if (offsets && offsets.length === lineCount + 1) {
    const totalHeight = offsets[lineCount]
    const maxScroll = Math.max(0, totalHeight - vh)
    const st = Math.min(Math.max(0, scrollTop), maxScroll)
    const first = findOffsetIndex(offsets, st)
    const last = findOffsetIndex(offsets, st + vh)
    const start = Math.max(0, Math.min(lineCount - 1, first - overscan))
    const end = Math.max(start, Math.min(lineCount, last + 1 + overscan))
    return {
      start,
      end,
      topPad: offsets[start],
      bottomPad: Math.max(0, totalHeight - offsets[end]),
      totalHeight,
    }
  }
  const totalHeight = lineCount * lineHeight
  const maxScroll = Math.max(0, totalHeight - vh)
  const st = Math.min(Math.max(0, scrollTop), maxScroll)
  const first = Math.floor(st / lineHeight)
  const last = Math.ceil((st + vh) / lineHeight)
  const start = Math.max(0, Math.min(lineCount - 1, first - overscan))
  const end = Math.max(start, Math.min(lineCount, last + overscan))
  return {
    start,
    end,
    topPad: start * lineHeight,
    bottomPad: Math.max(0, (lineCount - end) * lineHeight),
    totalHeight,
  }
}

function firstVisibleLineOf({ lineCount, scrollTop = 0, viewportHeight = DEFAULT_VIEWPORT_HEIGHT, lineHeight = CODE_LINE_HEIGHT, offsets = null }) {
  if (lineCount <= 0) return 0
  const vh = viewportHeight > 0 ? viewportHeight : DEFAULT_VIEWPORT_HEIGHT
  if (offsets && offsets.length === lineCount + 1) {
    const maxScroll = Math.max(0, offsets[lineCount] - vh)
    const st = Math.min(Math.max(0, scrollTop), maxScroll)
    return Math.max(0, Math.min(lineCount - 1, findOffsetIndex(offsets, st)))
  }
  const maxScroll = Math.max(0, lineCount * lineHeight - vh)
  const st = Math.min(Math.max(0, scrollTop), maxScroll)
  return Math.max(0, Math.min(lineCount - 1, Math.floor(st / lineHeight)))
}

function scrollTopForLine({ lineIndex, lineCount, viewportHeight = DEFAULT_VIEWPORT_HEIGHT, lineHeight = CODE_LINE_HEIGHT, offsets = null }) {
  if (lineCount <= 0) return 0
  const vh = viewportHeight > 0 ? viewportHeight : DEFAULT_VIEWPORT_HEIGHT
  const idx = Math.max(0, Math.min(lineCount - 1, lineIndex))
  if (offsets && offsets.length === lineCount + 1) {
    const maxScroll = Math.max(0, offsets[lineCount] - vh)
    return Math.min(maxScroll, Math.max(0, offsets[idx]))
  }
  const maxScroll = Math.max(0, lineCount * lineHeight - vh)
  return Math.min(maxScroll, Math.max(0, idx * lineHeight))
}

// Binary-searches rendered `tr[data-line]` rows in a live DOM container to find the exact
// 0-based line index and sub-line offset (`containerTop - rowTop`) currently intersecting the
// top of the viewport. Returns `null` when no rendered row intersects the viewport (e.g. right
// after a large scroll jump before React commits the new virtual window).
function measureVisibleDomAnchor(el) {
  if (!el || typeof el.querySelectorAll !== 'function' || typeof el.getBoundingClientRect !== 'function') return null
  const containerRect = el.getBoundingClientRect()
  if (!containerRect || containerRect.height <= 0) return null
  const rows = el.querySelectorAll('tr[data-line]')
  if (!rows || rows.length === 0) return null
  let lo = 0
  let hi = rows.length - 1
  let best = null
  let bestRect = null
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const rect = rows[mid].getBoundingClientRect()
    if (rect.bottom > containerRect.top + 1) {
      best = rows[mid]
      bestRect = rect
      hi = mid - 1
    } else {
      lo = mid + 1
    }
  }
  if (!best || !bestRect || bestRect.top >= containerRect.bottom) return null
  const lineNum = Number(best.getAttribute?.('data-line'))
  if (!Number.isInteger(lineNum) || lineNum <= 0) return null
  return {
    line: lineNum - 1,
    subOffset: Math.max(0, containerRect.top - bestRect.top),
  }
}

const ACTIVE_USER_SCROLL_GUARD_MS = 250

function computeTargetScrollTop({ targetLine, lineCount, isVirtualized, wrapOffsets, viewportHeight }) {
  if (!isVirtualized || !Number.isInteger(targetLine) || targetLine <= 0 || targetLine > lineCount) return 0
  const idx = targetLine - 1
  const lineY = wrapOffsets ? wrapOffsets[idx] : idx * CODE_LINE_HEIGHT
  return Math.max(0, Math.round(lineY - viewportHeight / 2))
}

function CodeLines({ text, language = '', targetLine = null, targetEndLine = null, lineNonce = 0, wordWrap = false, fileKey = '' }) {
  const source = String(text ?? '')
  const fileScope = fileKey || source
  const lines = useMemo(() => source.split(/\r?\n/), [source])
  const highlighted = useHighlightedLines(source, language)
  const wrapRef = useRef(null)
  const targetRef = useRef(null)
  const [viewport, setViewport] = useState({ height: DEFAULT_VIEWPORT_HEIGHT, width: DEFAULT_VIEWPORT_WIDTH })

  const isVirtualized = lines.length > CODE_VIRTUAL_THRESHOLD

  const wrapOffsets = useMemo(() => {
    if (!isVirtualized || !wordWrap) return null
    const charsPerLine = Math.max(20, Math.floor((viewport.width - 72) / 7.4))
    const offsets = new Float64Array(lines.length + 1)
    let y = 0
    for (let i = 0; i < lines.length; i += 1) {
      offsets[i] = y
      const wrappedRows = Math.max(1, Math.ceil(Math.max(1, lines[i].length) / charsPerLine))
      y += wrappedRows * CODE_LINE_HEIGHT
    }
    offsets[lines.length] = y
    return offsets
  }, [isVirtualized, wordWrap, lines, viewport.width])

  const [scrollTop, setScrollTop] = useState(() => computeTargetScrollTop({
    targetLine,
    lineCount: lines.length,
    isVirtualized,
    wrapOffsets,
    viewportHeight: viewport.height,
  }))
  const prevFileScopeRef = useRef(fileScope)
  const jumpedKeyRef = useRef(null)
  const linesLengthRef = useRef(lines.length)
  linesLengthRef.current = lines.length
  const wrapOffsetsRef = useRef(wrapOffsets)
  wrapOffsetsRef.current = wrapOffsets
  const viewportHeightRef = useRef(viewport.height)
  viewportHeightRef.current = viewport.height
  const liveScrollTopRef = useRef(scrollTop)
  const domAnchorRef = useRef(null)
  const pendingAnchorRef = useRef(null)
  const committedWindowRef = useRef({ start: 0, end: 0, scrollTop })
  const lastUserScrollTsRef = useRef(0)
  const programmaticScrollTopRef = useRef(null)
  const anchorRafRef = useRef(null)
  const prevLayoutRef = useRef({ fileScope, wrapOffsets, wordWrap, width: viewport.width, lineCount: lines.length })

  const resolveAnchor = useCallback((prevLayout) => {
    const rawSt = liveScrollTopRef.current
    const domAnchor = domAnchorRef.current
    // Validate any cached DOM anchor against the model/committed window covering `rawSt`
    // so a stale pre-render measurement after a big scroll jump can never poison the anchor.
    let anchorLine = null
    let subOffset = 0
    if (domAnchor !== null && Math.abs(domAnchor.scrollTop - rawSt) <= 2) {
      const modelWin = computeCodeWindow({
        lineCount: prevLayout.lineCount,
        scrollTop: rawSt,
        viewportHeight: viewport.height,
        lineHeight: CODE_LINE_HEIGHT,
        overscan: CODE_OVERSCAN,
        offsets: prevLayout.wrapOffsets,
      })
      const cw = committedWindowRef.current
      const inModel = domAnchor.line >= modelWin.start && domAnchor.line < modelWin.end
      const inCommitted = Math.abs(cw.scrollTop - rawSt) <= CODE_LINE_HEIGHT && domAnchor.line >= cw.start && domAnchor.line < cw.end
      if (inModel || inCommitted) {
        anchorLine = domAnchor.line
        subOffset = Math.max(0, domAnchor.subOffset ?? 0)
      }
    }
    if (anchorLine === null) {
      // If the currently committed DOM still covers `rawSt` (e.g. a small sub-line scroll
      // before rAF ran), measure it on demand; otherwise fall back purely to the model.
      const cw = committedWindowRef.current
      if (Math.abs(cw.scrollTop - rawSt) <= CODE_LINE_HEIGHT) {
        const liveDom = measureVisibleDomAnchor(wrapRef.current)
        if (liveDom !== null && liveDom.line >= cw.start && liveDom.line < cw.end) {
          anchorLine = liveDom.line
          subOffset = liveDom.subOffset
        }
      }
    }
    if (anchorLine === null) {
      anchorLine = firstVisibleLineOf({
        lineCount: prevLayout.lineCount,
        scrollTop: rawSt,
        viewportHeight: viewport.height,
        lineHeight: CODE_LINE_HEIGHT,
        offsets: prevLayout.wrapOffsets,
      })
      subOffset = 0
    }
    const clampedLine = Math.min(anchorLine, Math.max(0, lines.length - 1))
    const baseScroll = scrollTopForLine({
      lineIndex: clampedLine,
      lineCount: lines.length,
      viewportHeight: viewport.height,
      lineHeight: CODE_LINE_HEIGHT,
      offsets: wrapOffsets,
    })
    const totalHeight = wrapOffsets ? wrapOffsets[lines.length] : lines.length * CODE_LINE_HEIGHT
    const maxScroll = Math.max(0, totalHeight - viewport.height)
    const nextScroll = Math.min(maxScroll, baseScroll + Math.min(subOffset, Math.max(0, CODE_LINE_HEIGHT - 4)))
    return { anchorLine: clampedLine, subOffset, nextScroll }
  }, [lines.length, viewport.height, wrapOffsets])

  useEffect(() => {
    const el = wrapRef.current
    if (!el) return undefined
    const measure = () => {
      const nextH = el.clientHeight > 0 ? el.clientHeight : DEFAULT_VIEWPORT_HEIGHT
      const nextW = el.clientWidth > 0 ? el.clientWidth : DEFAULT_VIEWPORT_WIDTH
      setViewport(cur => (cur.height === nextH && cur.width === nextW ? cur : { height: nextH, width: nextW }))
    }
    measure()
    if (typeof ResizeObserver !== 'function') return undefined
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [fileScope])

  useEffect(() => () => {
    if (anchorRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(anchorRafRef.current)
      anchorRafRef.current = null
    }
  }, [])

  // Jump at most once per unique `(fileScope, targetLine)` so subsequent user scrolling,
  // viewport resizes, and word-wrap toggles stay at the user's current scroll position.
  useEffect(() => {
    const fileChanged = prevFileScopeRef.current !== fileScope
    prevFileScopeRef.current = fileScope
    const lineCount = linesLengthRef.current
    const hasTarget = Number.isInteger(targetLine) && targetLine > 0 && targetLine <= lineCount
    if (!hasTarget) {
      jumpedKeyRef.current = null
      if (fileChanged) {
        liveScrollTopRef.current = 0
        domAnchorRef.current = null
        pendingAnchorRef.current = null
        programmaticScrollTopRef.current = 0
        if (wrapRef.current) wrapRef.current.scrollTop = 0
        setScrollTop(0)
      }
      return
    }
    const jumpKey = `${fileScope}\0${targetLine}\0${lineNonce}`
    if (jumpedKeyRef.current === jumpKey) return
    jumpedKeyRef.current = jumpKey
    if (isVirtualized) {
      const el = wrapRef.current
      const vh = el && el.clientHeight > 0 ? el.clientHeight : viewportHeightRef.current
      const nextScroll = computeTargetScrollTop({
        targetLine,
        lineCount,
        isVirtualized: true,
        wrapOffsets: wrapOffsetsRef.current,
        viewportHeight: vh,
      })
      liveScrollTopRef.current = nextScroll
      domAnchorRef.current = null
      pendingAnchorRef.current = null
      programmaticScrollTopRef.current = nextScroll
      if (el) el.scrollTop = nextScroll
      setScrollTop(nextScroll)
    } else {
      targetRef.current?.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
    }
  }, [fileScope, targetLine, lineNonce, isVirtualized])

  const markUserScrollIntent = useCallback(() => {
    lastUserScrollTsRef.current = Date.now()
    pendingAnchorRef.current = null
  }, [])

  const onScroll = useCallback((event) => {
    if (!isVirtualized) return
    const el = event.currentTarget
    const next = Math.max(0, el?.scrollTop ?? 0)
    if (programmaticScrollTopRef.current !== null && Math.abs(next - programmaticScrollTopRef.current) <= 2) {
      programmaticScrollTopRef.current = null
      return
    }
    programmaticScrollTopRef.current = null
    // Only treat `onScroll` as continuing an active user scroll if a real user input inside the
    // scroll container (`wheel`, `touch`, `pointerdown`, `keydown`) happened recently. Browser
    // reflows during panel-splitter drags fire `scroll` without user scroll input inside this
    // container and must NOT trigger the active-scroll guard.
    if (Date.now() - lastUserScrollTsRef.current < 600) {
      lastUserScrollTsRef.current = Date.now()
    }
    pendingAnchorRef.current = null
    liveScrollTopRef.current = next
    // Never measure DOM rows synchronously during `onScroll`: after a large jump, React has not
    // yet rendered the new virtual window. Post-render `useLayoutEffect` (or rAF for sub-line
    // scrolls that do not re-render) records the anchor once the rendered window covers `next`.
    domAnchorRef.current = null
    let willRerender = false
    setScrollTop((cur) => {
      if (cur === next) return cur
      if (next === 0 || Math.abs(cur - next) >= CODE_LINE_HEIGHT) {
        willRerender = true
        return next
      }
      if (el && Number.isFinite(el.scrollHeight) && Number.isFinite(el.clientHeight) && el.scrollHeight > 0 && next + el.clientHeight >= el.scrollHeight - 1) {
        willRerender = true
        return next
      }
      return cur
    })
    if (!willRerender && typeof requestAnimationFrame === 'function') {
      if (anchorRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(anchorRafRef.current)
      }
      anchorRafRef.current = requestAnimationFrame(() => {
        anchorRafRef.current = null
        const node = wrapRef.current
        if (!node || Math.abs(node.scrollTop - liveScrollTopRef.current) > 2) return
        const cw = committedWindowRef.current
        if (Math.abs(cw.scrollTop - liveScrollTopRef.current) > CODE_LINE_HEIGHT) return
        const measured = measureVisibleDomAnchor(node)
        if (measured !== null && measured.line >= cw.start && measured.line < cw.end) {
          domAnchorRef.current = { line: measured.line, subOffset: measured.subOffset, scrollTop: liveScrollTopRef.current }
        }
      })
    }
  }, [isVirtualized])

  // On the exact render where layout changes (e.g. toggling word wrap or width resize),
  // derive the remapped scrollTop purely from the previous layout so frame 0 renders the
  // anchored line immediately with zero blank frames.
  const prevLayout = prevLayoutRef.current
  const layoutWillChange = isVirtualized
    && prevLayout.fileScope === fileScope
    && (prevLayout.wrapOffsets !== wrapOffsets || prevLayout.lineCount !== lines.length)
  const widthResizeDuringActiveScroll = layoutWillChange
    && prevLayout.wordWrap === wordWrap
    && prevLayout.lineCount === lines.length
    && prevLayout.width !== viewport.width
    && (Date.now() - lastUserScrollTsRef.current < ACTIVE_USER_SCROLL_GUARD_MS)
  const effectiveScrollTop = layoutWillChange && !widthResizeDuringActiveScroll
    ? resolveAnchor(prevLayout).nextScroll
    : scrollTop

  const { start, end, topPad, bottomPad } = isVirtualized
    ? computeCodeWindow({
      lineCount: lines.length,
      scrollTop: effectiveScrollTop,
      viewportHeight: viewport.height,
      lineHeight: CODE_LINE_HEIGHT,
      overscan: CODE_OVERSCAN,
      offsets: wrapOffsets,
    })
    : { start: 0, end: lines.length, topPad: 0, bottomPad: 0 }

  // Synchronously commit layout remaps, apply in-place DOM anchor correction before paint
  // (eliminating cumulative drift from model-vs-DOM wrapped height differences), and record
  // fresh post-render DOM anchors only when the rendered window covers `liveScrollTop`.
  useLayoutEffect(() => {
    const prev = prevLayoutRef.current
    const nextLayout = { fileScope, wrapOffsets, wordWrap, width: viewport.width, lineCount: lines.length }
    prevLayoutRef.current = nextLayout
    committedWindowRef.current = { start, end, scrollTop: effectiveScrollTop }
    if (!isVirtualized || prev.fileScope !== fileScope) return

    const el = wrapRef.current
    const totalHeight = wrapOffsets ? wrapOffsets[lines.length] : lines.length * CODE_LINE_HEIGHT
    const maxModelScroll = Math.max(0, totalHeight - viewport.height)
    const alignAnchorInDom = (anchorLine, desiredSubOffset, fallbackScroll, remainingPasses) => {
      let targetScroll = fallbackScroll
      let appliedSub = Math.max(0, desiredSubOffset)
      if (el) {
        programmaticScrollTopRef.current = targetScroll
        el.scrollTop = targetScroll
        const anchorRow = el.querySelector?.(`tr[data-line="${anchorLine + 1}"]`)
        const cRect = el.getBoundingClientRect?.()
        if (anchorRow && cRect && cRect.height > 0) {
          const rowRect = anchorRow.getBoundingClientRect?.()
          if (rowRect) {
            appliedSub = Math.max(0, Math.min(desiredSubOffset, Math.max(0, Math.floor(rowRect.height) - 4)))
            const delta = (rowRect.top - cRect.top) + appliedSub
            const maxDomScroll = Number.isFinite(el.scrollHeight) && Number.isFinite(el.clientHeight) && el.scrollHeight > el.clientHeight
              ? el.scrollHeight - el.clientHeight
              : maxModelScroll
            if (Math.abs(delta) > 0.5) {
              targetScroll = Math.max(0, Math.min(maxDomScroll, el.scrollTop + delta))
              programmaticScrollTopRef.current = targetScroll
              el.scrollTop = targetScroll
            }
          }
        }
      }
      liveScrollTopRef.current = targetScroll
      domAnchorRef.current = { line: anchorLine, subOffset: appliedSub, scrollTop: targetScroll }
      if (remainingPasses > 0 && Math.abs(targetScroll - effectiveScrollTop) >= CODE_LINE_HEIGHT) {
        pendingAnchorRef.current = { line: anchorLine, subOffset: appliedSub, remaining: remainingPasses }
      } else {
        pendingAnchorRef.current = null
      }
      setScrollTop(targetScroll)
    }

    const layoutChanged = prev.wrapOffsets !== wrapOffsets || prev.lineCount !== lines.length
    if (layoutChanged) {
      const pureWidthResize = prev.wordWrap === wordWrap && prev.lineCount === lines.length && prev.width !== viewport.width
      if (pureWidthResize && Date.now() - lastUserScrollTsRef.current < ACTIVE_USER_SCROLL_GUARD_MS) {
        domAnchorRef.current = null
        if (liveScrollTopRef.current > maxModelScroll) {
          liveScrollTopRef.current = maxModelScroll
          programmaticScrollTopRef.current = maxModelScroll
          if (el) el.scrollTop = maxModelScroll
          setScrollTop(maxModelScroll)
          return
        }
        if (el && Math.abs(el.scrollTop - liveScrollTopRef.current) <= 2) {
          const measured = measureVisibleDomAnchor(el)
          if (measured !== null && measured.line >= start && measured.line < end) {
            domAnchorRef.current = { line: measured.line, subOffset: measured.subOffset, scrollTop: liveScrollTopRef.current }
          }
        }
        return
      }
      const { anchorLine, subOffset, nextScroll } = resolveAnchor(prev)
      alignAnchorInDom(anchorLine, subOffset, nextScroll, 3)
      return
    }

    // Converge any pending 2nd-order DOM anchor correction (when `topPad` shifted on re-render)
    // synchronously before browser paint.
    if (pendingAnchorRef.current !== null) {
      const pending = pendingAnchorRef.current
      if (pending.remaining > 0 && el) {
        const anchorRow = el.querySelector?.(`tr[data-line="${pending.line + 1}"]`)
        const cRect = el.getBoundingClientRect?.()
        if (anchorRow && cRect && cRect.height > 0) {
          const rowRect = anchorRow.getBoundingClientRect?.()
          if (rowRect) {
            const appliedSub = Math.max(0, Math.min(pending.subOffset, Math.max(0, Math.floor(rowRect.height) - 4)))
            const delta = (rowRect.top - cRect.top) + appliedSub
            if (Math.abs(delta) > 0.5) {
              const maxDomScroll = Number.isFinite(el.scrollHeight) && Number.isFinite(el.clientHeight) && el.scrollHeight > el.clientHeight
                ? el.scrollHeight - el.clientHeight
                : maxModelScroll
              const corrected = Math.max(0, Math.min(maxDomScroll, el.scrollTop + delta))
              programmaticScrollTopRef.current = corrected
              el.scrollTop = corrected
              liveScrollTopRef.current = corrected
              domAnchorRef.current = { line: pending.line, subOffset: appliedSub, scrollTop: corrected }
              if (Math.abs(corrected - scrollTop) >= CODE_LINE_HEIGHT) {
                pendingAnchorRef.current = { line: pending.line, subOffset: appliedSub, remaining: pending.remaining - 1 }
                setScrollTop(corrected)
                return
              }
              pendingAnchorRef.current = null
              return
            }
          }
        }
      }
      pendingAnchorRef.current = null
    }

    if (liveScrollTopRef.current > maxModelScroll) {
      liveScrollTopRef.current = maxModelScroll
      domAnchorRef.current = null
      programmaticScrollTopRef.current = maxModelScroll
      if (el) el.scrollTop = maxModelScroll
      setScrollTop(maxModelScroll)
      return
    }

    // Record a fresh post-render DOM anchor only when the committed window covers `liveScrollTop`.
    if (el && Math.abs(el.scrollTop - liveScrollTopRef.current) <= 2) {
      const measured = measureVisibleDomAnchor(el)
      if (measured !== null && measured.line >= start && measured.line < end) {
        domAnchorRef.current = { line: measured.line, subOffset: measured.subOffset, scrollTop: liveScrollTopRef.current }
      }
    }
  }, [isVirtualized, fileScope, wrapOffsets, wordWrap, viewport.width, lines.length, viewport.height, start, end, scrollTop, effectiveScrollTop, resolveAnchor])

  const visibleRows = []
  if (topPad > 0) {
    visibleRows.push(h('tr', { key: 'pad-top', className: 'dsb-pv-spacer', 'aria-hidden': true },
      h('td', { colSpan: 2, style: { height: `${topPad}px`, padding: 0, border: 0 } })))
  }
  const hasRange = Number.isInteger(targetLine) && targetLine > 0
    && Number.isInteger(targetEndLine) && targetEndLine >= targetLine
  for (let idx = start; idx < end; idx += 1) {
    const lineNum = idx + 1
    const isTarget = hasRange
      ? (lineNum >= targetLine && lineNum <= targetEndLine)
      : (targetLine === lineNum)
    const isFirstTarget = targetLine === lineNum
    const tokens = highlighted?.[idx]
    const content = tokens && tokens.length > 0 ? renderTokenList(tokens, `l${idx}`) : (lines[idx] || '\u00a0')
    visibleRows.push(h('tr', {
      key: idx,
      ref: isFirstTarget ? targetRef : undefined,
      'data-line': lineNum,
      'data-target-line': isTarget ? '' : undefined,
    },
    h('td', { className: 'dsb-pv-ln', 'aria-hidden': true }, lineNum),
    h('td', { className: 'dsb-pv-line' }, content)))
  }
  if (bottomPad > 0) {
    visibleRows.push(h('tr', { key: 'pad-bot', className: 'dsb-pv-spacer', 'aria-hidden': true },
      h('td', { colSpan: 2, style: { height: `${bottomPad}px`, padding: 0, border: 0 } })))
  }

  return h('div', {
    ref: wrapRef,
    className: 'dsb-pv-code-wrap',
    style: isVirtualized ? { overflowAnchor: 'none' } : undefined,
    'data-wrap': wordWrap ? '' : undefined,
    'data-virtualized': isVirtualized ? '' : undefined,
    'data-total-lines': lines.length,
    onScroll,
    onWheel: isVirtualized ? markUserScrollIntent : undefined,
    onTouchStart: isVirtualized ? markUserScrollIntent : undefined,
    onTouchMove: isVirtualized ? markUserScrollIntent : undefined,
    onPointerDown: isVirtualized ? markUserScrollIntent : undefined,
    onKeyDown: isVirtualized ? markUserScrollIntent : undefined,
  },
  h('table', { className: highlighted ? 'dsb-pv-code hljs' : 'dsb-pv-code' },
    h('tbody', null, visibleRows)))
}

function TablePreview({ text, delimiter }) {
  const { headers, rows, truncatedRows } = useMemo(
    () => parseDelimitedTable(text, delimiter),
    [text, delimiter],
  )
  if (headers.length === 0) return h('div', { className: 'dsb-rp-empty' }, t('Empty file'))
  return h('div', { className: 'dsb-pv-table-wrap' },
    h('table', { className: 'dsb-pv-table' },
      h('thead', null, h('tr', null,
        h('th', { className: 'dsb-pv-rn', 'aria-hidden': true }, '#'),
        headers.map((col, idx) => h('th', { key: idx }, col || t('Column {n}', { n: idx + 1 }))))),
      h('tbody', null, rows.map((cells, rIdx) => h('tr', { key: rIdx },
        h('td', { className: 'dsb-pv-rn' }, rIdx + 1),
        headers.map((_, cIdx) => h('td', { key: cIdx }, cells[cIdx] ?? '')))))),
    truncatedRows ? h('p', { className: 'dsb-pv-note' }, t('Showing first {count} rows', { count: MAX_TABLE_ROWS })) : null)
}

export function colIndexToLetters(index) {
  let n = index + 1
  let out = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    out = String.fromCharCode(65 + rem) + out
    n = Math.floor((n - 1) / 26)
  }
  return out
}

const UNSUPPORTED_XLSX_LABELS = {
  charts: 'Charts',
  conditionalFormatting: 'Conditional formatting',
  pivotTables: 'Pivot tables',
  drawings: 'Drawings',
  macros: 'Macros',
  comments: 'Comments',
  sparklines: 'Sparklines',
}

function officeUnavailableMessage(reason) {
  switch (reason) {
    case 'timeout': return t('Document conversion timed out. Try opening it in a local app.')
    case 'busy': return t('Office preview is busy with another document. Try again in a moment.')
    case 'encrypted': return t('This document is password-protected or encrypted and cannot be previewed.')
    case 'missing-font': return t('Document conversion failed due to missing system fonts.')
    default: return t('Office preview is unavailable on this host')
  }
}

function SpreadsheetPreview({ file }) {
  const sheets = useMemo(() => (Array.isArray(file.sheets) ? file.sheets : []), [file.sheets])
  const initialIndex = useMemo(() => {
    const visible = sheets.findIndex(sheet => sheet.state !== 'hidden' && sheet.state !== 'veryHidden')
    return visible >= 0 ? visible : 0
  }, [file.path, sheets])
  const [sheetIdx, setSheetIdx] = useState(initialIndex)
  const [selected, setSelected] = useState(null)
  const [copiedCell, setCopiedCell] = useState(false)
  const tabRefs = useRef([])
  const copyTimer = useRef(0)

  useEffect(() => {
    setSheetIdx(initialIndex)
    setSelected(null)
    setCopiedCell(false)
  }, [file.path, initialIndex])
  useEffect(() => () => { if (copyTimer.current) clearTimeout(copyTimer.current) }, [])

  const safeIdx = sheetIdx >= 0 && sheetIdx < sheets.length ? sheetIdx : 0
  const sheet = sheets[safeIdx] ?? null
  const rows = Array.isArray(sheet?.rows) ? sheet.rows : []
  const colCount = Math.max(0, sheet?.colCount ?? (rows[0]?.length ?? 0))
  const colHeaders = useMemo(() => Array.from({ length: colCount }, (_, idx) => colIndexToLetters(idx)), [colCount])

  const mergeLayout = useMemo(() => {
    const spans = new Map()
    const covered = new Set()
    for (const m of sheet?.merges ?? []) {
      const rowSpan = Math.max(1, (m.r2 - m.r1) + 1)
      const colSpan = Math.max(1, (m.c2 - m.c1) + 1)
      if (rowSpan === 1 && colSpan === 1) continue
      spans.set(`${m.r1}:${m.c1}`, { rowSpan, colSpan })
      for (let r = m.r1; r <= m.r2; r += 1) {
        for (let c = m.c1; c <= m.c2; c += 1) {
          if (r !== m.r1 || c !== m.c1) covered.add(`${r}:${c}`)
        }
      }
    }
    return { spans, covered }
  }, [sheet])

  if (!sheet) return h('div', { className: 'dsb-rp-empty' }, t('Empty file'))

  const rowCount = sheet.rowCount ?? rows.length
  const totalRowsLabel = Number.isFinite(sheet.totalRows) ? sheet.totalRows : `${rowCount}+`
  const truncationParts = [
    sheet.truncatedRows
      ? (Number.isFinite(sheet.totalRows)
        ? t('Showing first {shown} of {total} rows', { shown: rowCount, total: sheet.totalRows })
        : t('Showing first {count} rows', { count: rowCount }))
      : null,
    sheet.truncatedCols ? t('Showing first {shown} of {total} columns', { shown: colCount, total: sheet.totalCols }) : null,
    file.truncatedSheets ? t('Showing first {shown} of {total} sheets', { shown: sheets.length, total: file.totalSheets }) : null,
    (sheet.truncatedText || sheet.truncatedBySize || file.truncatedText) ? t('Preview truncated for size') : null,
  ].filter(Boolean)

  const hasFormulas = (sheet.formulaCount ?? 0) > 0 || file.hints?.hasFormulas === true
  const unsupportedKeys = Array.from(new Set([
    ...(Array.isArray(file.hints?.unsupported) ? file.hints.unsupported : []),
    ...(Array.isArray(sheet.unsupported) ? sheet.unsupported : []),
  ]))
  const hintParts = [
    hasFormulas ? t('Formulas show cached values only and are not recalculated') : null,
    unsupportedKeys.length > 0
      ? t('Some elements are not shown in preview: {items}', {
        items: unsupportedKeys.map(key => t(UNSUPPORTED_XLSX_LABELS[key] ?? key)).join(', '),
      })
      : null,
  ].filter(Boolean)

  const activeCell = selected && rows[selected.r] ? rows[selected.r][selected.c] ?? null : null
  const activeRef = selected ? `${colIndexToLetters(selected.c)}${selected.r + 1}` : ''
  const activeText = activeCell ? (activeCell.f ? `${activeCell.f}  →  ${activeCell.v}` : activeCell.v) : ''

  const copySelected = () => {
    if (!activeCell) return
    const text = activeCell.v ?? ''
    void writeClipboard(text).then((ok) => {
      if (!ok) return
      setCopiedCell(true)
      if (copyTimer.current) clearTimeout(copyTimer.current)
      copyTimer.current = setTimeout(() => { copyTimer.current = 0; setCopiedCell(false) }, 1200)
    })
  }

  const onTabKeyDown = (event) => {
    if (sheets.length <= 1) return
    let next = -1
    if (event.key === 'ArrowRight') next = (safeIdx + 1) % sheets.length
    else if (event.key === 'ArrowLeft') next = (safeIdx - 1 + sheets.length) % sheets.length
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = sheets.length - 1
    if (next < 0) return
    event.preventDefault()
    setSheetIdx(next)
    setSelected(null)
    tabRefs.current[next]?.focus?.()
  }

  return h('div', { className: 'dsb-pv-xlsx' },
    h('div', { className: 'dsb-pv-formula-bar' },
      h('span', { className: 'dsb-pv-cell-ref' }, activeRef || `${totalRowsLabel} × ${sheet.totalCols ?? colCount}`),
      h('span', { className: 'dsb-pv-cell-val', title: activeText },
        selected
          ? (activeCell?.f
            ? h('span', null, h('code', { className: 'dsb-pv-formula-expr' }, activeCell.f), activeCell.v !== activeCell.f ? ` = ${activeCell.v}` : '')
            : (activeCell?.v ?? ''))
          : t('Click a cell to inspect')),
      activeCell ? h('button', {
        type: 'button',
        className: 'bt-icon-btn dsb-pv-copy',
        'aria-label': copiedCell ? t('Copied') : t('Copy'),
        title: copiedCell ? t('Copied') : t('Copy'),
        onClick: copySelected,
      }, copiedCell ? h(CheckIcon) : h(CopyIcon)) : null),
    truncationParts.length > 0
      ? h('div', { className: 'dsb-pv-banner' }, truncationParts.join(' · '))
      : null,
    hintParts.length > 0
      ? h('div', { className: 'dsb-pv-banner dsb-pv-xlsx-hints', role: 'note' }, hintParts.join(' · '))
      : null,
    rows.length === 0 || colCount === 0
      ? h('div', { className: 'dsb-rp-empty' }, t('Empty sheet'))
      : h('div', { className: 'dsb-pv-table-wrap dsb-pv-sheet-wrap' },
        h('table', { className: 'dsb-pv-table dsb-pv-sheet' },
          h('thead', null, h('tr', null,
            h('th', { className: 'dsb-pv-rn dsb-pv-sheet-corner', 'aria-hidden': true }, ''),
            colHeaders.map((letter, cIdx) => h('th', {
              key: letter,
              scope: 'col',
              'data-active': selected?.c === cIdx ? '' : undefined,
            }, letter)))),
          h('tbody', null, rows.map((row, rIdx) => h('tr', { key: rIdx },
            h('td', {
              className: 'dsb-pv-rn',
              'data-active': selected?.r === rIdx ? '' : undefined,
            }, rIdx + 1),
            colHeaders.map((_, cIdx) => {
              const key = `${rIdx}:${cIdx}`
              if (mergeLayout.covered.has(key)) return null
              const span = mergeLayout.spans.get(key)
              const cell = row?.[cIdx] ?? null
              const isSelected = selected?.r === rIdx && selected?.c === cIdx
              const cls = [
                'dsb-pv-sheet-cell',
                file.database === true && rIdx === 0 ? 'is-db-head' : '',
                cell?.num ? 'is-num' : '',
                cell?.err ? 'is-err' : '',
                cell?.f ? 'has-formula' : '',
              ].filter(Boolean).join(' ')
              return h('td', {
                key: cIdx,
                className: cls,
                rowSpan: span?.rowSpan,
                colSpan: span?.colSpan,
                'data-selected': isSelected ? '' : undefined,
                title: cell?.f ? `${cell.f}\n${cell.v}` : (cell?.v || undefined),
                onClick: () => setSelected({ r: rIdx, c: cIdx }),
              }, cell?.v ?? '')
            })))))),
    h('div', {
      className: 'dsb-pv-sheet-tabs',
      role: 'tablist',
      'aria-label': file.database === true ? t('Tables') : t('Sheets'),
      onKeyDown: onTabKeyDown,
    },
    sheets.map((entry, idx) => h('button', {
      key: `${entry.name}:${idx}`,
      ref: (el) => { tabRefs.current[idx] = el },
      type: 'button',
      role: 'tab',
      className: 'dsb-pv-sheet-tab',
      'aria-selected': idx === safeIdx,
      tabIndex: idx === safeIdx ? 0 : -1,
      'data-hidden-sheet': entry.state && entry.state !== 'visible' ? '' : undefined,
      onClick: () => { setSheetIdx(idx); setSelected(null) },
    }, entry.name))))
}

function stepZoom(steps, current, delta) {
  const base = current ?? 100
  if (delta > 0) {
    const next = steps.find(step => step > base)
    return next ?? steps[steps.length - 1]
  }
  const prev = [...steps].reverse().find(step => step < base)
  return prev ?? steps[0]
}

function ZoomControls({ zoom, steps, onChange, allowFit = false, fitLabel = null }) {
  const minStep = steps[0]
  const maxStep = steps[steps.length - 1]
  const effective = zoom ?? 100
  const label = zoom === null ? (fitLabel || t('Fit to view')) : `${zoom}%`
  return h('div', { className: 'dsb-pv-zoom', role: 'group', 'aria-label': t('Zoom') },
    h('button', {
      type: 'button',
      className: 'bt-icon-btn dsb-pv-zoom-btn',
      'aria-label': t('Zoom out'),
      title: t('Zoom out'),
      disabled: zoom !== null && effective <= minStep,
      onClick: () => onChange(stepZoom(steps, zoom, -1)),
    }, h(MinusIcon)),
    h('button', {
      type: 'button',
      className: 'dsb-pv-zoom-readout',
      'aria-label': t('Reset zoom'),
      title: t('Reset zoom'),
      onClick: () => onChange(allowFit ? (zoom === null ? 100 : null) : 100),
    }, label),
    h('button', {
      type: 'button',
      className: 'bt-icon-btn dsb-pv-zoom-btn',
      'aria-label': t('Zoom in'),
      title: t('Zoom in'),
      disabled: zoom !== null && effective >= maxStep,
      onClick: () => onChange(stepZoom(steps, zoom, 1)),
    }, h(PlusSmallIcon)))
}

function usePdfBlobUrl(file, onReload = null) {
  const inlineBlobUrl = useBlobUrl(file?.base64, file?.mime || 'application/pdf')
  const [streamState, setStreamState] = useState({ src: '', url: null, loading: false, error: false })
  const mediaUrl = !file?.base64 && typeof file?.mediaUrl === 'string' ? file.mediaUrl : ''
  const retriedKeyRef = useRef('')
  const onReloadRef = useRef(onReload)
  onReloadRef.current = onReload

  useEffect(() => {
    if (!mediaUrl || typeof fetch !== 'function' || typeof URL?.createObjectURL !== 'function') {
      setStreamState({ src: '', url: null, loading: false, error: false })
      return undefined
    }
    const fileKey = `${file?.root || ''}:${file?.path || file?.name || ''}`
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    let objectUrl = null
    let alive = true
    setStreamState({ src: mediaUrl, url: null, loading: true, error: false })
    void fetch(mediaUrl, { credentials: 'same-origin', ...(controller ? { signal: controller.signal } : {}) })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return res.blob()
      })
      .then((blob) => {
        if (!alive) return
        retriedKeyRef.current = ''
        const pdfBlob = blob.type === 'application/pdf' ? blob : new Blob([blob], { type: 'application/pdf' })
        objectUrl = URL.createObjectURL(pdfBlob)
        setStreamState({ src: mediaUrl, url: objectUrl, loading: false, error: false })
      })
      .catch(() => {
        if (!alive || controller?.signal?.aborted) return
        if (typeof onReloadRef.current === 'function' && retriedKeyRef.current !== fileKey) {
          retriedKeyRef.current = fileKey
          void Promise.resolve(onReloadRef.current()).catch(() => {
            if (alive) setStreamState({ src: mediaUrl, url: null, loading: false, error: true })
          })
          return
        }
        setStreamState({ src: mediaUrl, url: null, loading: false, error: true })
      })
    return () => {
      alive = false
      controller?.abort?.()
      if (objectUrl && typeof URL?.revokeObjectURL === 'function') URL.revokeObjectURL(objectUrl)
    }
  }, [mediaUrl, file?.root, file?.path, file?.name])

  if (file?.base64) return { blobUrl: inlineBlobUrl, loading: false, error: false }
  if (mediaUrl) {
    const active = streamState.src === mediaUrl ? streamState : { url: null, loading: true, error: false }
    return { blobUrl: active.url, loading: active.loading, error: active.error }
  }
  return { blobUrl: null, loading: false, error: false }
}

function PdfPreview({ file, onReload = null }) {
  const { blobUrl, loading, error } = usePdfBlobUrl(file, onReload)
  const [zoom, setZoom] = useState(null)
  useEffect(() => { setZoom(null) }, [file?.path, file?.base64, file?.mediaUrl])
  const isScaled = zoom !== null && zoom !== 100
  const scale = isScaled ? zoom / 100 : 1
  const canvasStyle = isScaled
    ? { width: `${Math.max(100, zoom)}%`, height: `${Math.max(100, zoom)}%` }
    : undefined
  const frameStyle = isScaled
    ? {
        width: `${(100 / scale).toFixed(3)}%`,
        height: `${(100 / scale).toFixed(3)}%`,
        transform: `scale(${scale})`,
        transformOrigin: '0 0',
      }
    : undefined
  return h('div', { className: 'dsb-pv-pdf-wrap' },
    h('div', { className: 'dsb-pv-banner dsb-pv-pdf-bar' },
      h('div', { className: 'dsb-pv-pdf-left' },
        file.convertedFrom ? h('span', null, t('Converted from {ext}', { ext: file.convertedFrom.toUpperCase() })) : null),
      blobUrl ? h(ZoomControls, { zoom, steps: PDF_ZOOM_STEPS, onChange: setZoom, allowFit: true, fitLabel: t('Fit to width') }) : null),
    loading
      ? h('div', { className: 'dsb-rp-empty' }, t('Loading…'))
      : blobUrl
        ? h('div', { className: isScaled ? 'dsb-pv-pdf-stage is-zoomed' : 'dsb-pv-pdf-stage', 'data-zoom': zoom === null ? 'fit' : String(zoom) },
          h('div', { className: 'dsb-pv-pdf-canvas', style: canvasStyle },
            h('iframe', {
              key: blobUrl,
              className: 'dsb-pv-frame dsb-pv-pdf-frame',
              src: blobUrl,
              title: file.name,
              style: frameStyle,
              'data-zoom': zoom === null ? 'fit' : String(zoom),
            })))
        : h('div', { className: 'dsb-rp-empty' }, error ? t('Could not load PDF preview') : t('Preview unavailable in this environment')))
}

function ImagePreview({ file, onReload = null }) {
  const blobUrl = useBlobUrl(file.base64, file.mime)
  const [zoom, setZoom] = useState(null)
  const [natural, setNatural] = useState({ w: 0, h: 0 })
  const [copyState, setCopyState] = useState('idle') // 'idle' | 'copied' | 'error'
  const wrapRef = useRef(null)
  const copyTimer = useRef(0)
  const fileKey = `${file?.root || ''}:${file?.path || file?.name || ''}`
  const mediaSrc = !file?.base64 && typeof file?.mediaUrl === 'string' ? file.mediaUrl : ''
  const { onLoaded: onMediaLoaded, onError: onMediaError } = useMediaErrorRecovery(fileKey, mediaSrc, onReload)

  useEffect(() => {
    setZoom(null)
    setNatural({ w: 0, h: 0 })
    setCopyState('idle')
  }, [file?.path, file?.base64, file?.mediaUrl])

  useEffect(() => () => { if (copyTimer.current) clearTimeout(copyTimer.current) }, [])

  useEffect(() => {
    const el = wrapRef.current
    if (!el || typeof el.addEventListener !== 'function') return undefined
    const onWheel = (event) => {
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      const delta = event.deltaY < 0 ? 1 : -1
      setZoom(current => stepZoom(IMAGE_ZOOM_STEPS, current, delta))
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => { el.removeEventListener('wheel', onWheel) }
  }, [file?.path, file?.base64, file?.mediaUrl])

  const src = blobUrl ?? (file.base64 ? `data:${file.mime};base64,${file.base64}` : (typeof file.mediaUrl === 'string' ? file.mediaUrl : ''))
  if (!src) return h('div', { className: 'dsb-rp-empty' }, t('Preview unavailable in this environment'))

  const isSvg = file.kind === 'svg' || file.mime === 'image/svg+xml'

  const copyImage = async () => {
    if (isSvg) return
    let ok = false
    const bridge = typeof window !== 'undefined' ? window.dsBotApp : null
    if (typeof bridge?.copyImage === 'function' && file.base64) {
      try {
        const res = await bridge.copyImage(file.base64, file.mime)
        ok = res?.ok === true
      } catch { ok = false }
    } else if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.write === 'function' && typeof ClipboardItem === 'function') {
      try {
        let rawBlob = null
        if (file.base64) {
          const bytes = decodeBase64Bytes(file.base64)
          if (bytes) rawBlob = new Blob([bytes], { type: file.mime || 'image/png' })
        } else if (file.mediaUrl && typeof fetch === 'function') {
          const res = await fetch(file.mediaUrl, { credentials: 'same-origin' })
          if (res.ok) rawBlob = await res.blob()
        }
        if (rawBlob) {
          const clipBlob = rawBlob.type === 'image/png' ? rawBlob : await convertImageBlobToPng(rawBlob)
          if (clipBlob) {
            await navigator.clipboard.write([new ClipboardItem({ [clipBlob.type || 'image/png']: clipBlob })])
            ok = true
          }
        }
      } catch { ok = false }
    }
    setCopyState(ok ? 'copied' : 'error')
    if (copyTimer.current) clearTimeout(copyTimer.current)
    copyTimer.current = setTimeout(() => { copyTimer.current = 0; setCopyState('idle') }, ok ? 1200 : 1800)
  }

  const copyLabel = copyState === 'copied'
    ? t('Copied')
    : copyState === 'error'
      ? t('Copy failed')
      : t('Copy image')

  const imgStyle = zoom === null
    ? undefined
    : (natural.w > 0
      ? { width: `${Math.round((natural.w * zoom) / 100)}px`, height: 'auto', maxWidth: 'none', maxHeight: 'none' }
      : { width: `${zoom}%`, maxWidth: 'none', maxHeight: 'none' })

  return h('div', { className: 'dsb-pv-image-shell' },
    h('div', { className: 'dsb-pv-banner dsb-pv-image-bar' },
      natural.w > 0 ? h('span', { className: 'dsb-pv-image-dims' }, `${natural.w} × ${natural.h}`) : h('span', null),
      h('div', { className: 'dsb-pv-image-actions' },
        h(ZoomControls, { zoom, steps: IMAGE_ZOOM_STEPS, onChange: setZoom, allowFit: true }),
        !isSvg ? h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm',
          'data-copy-state': copyState,
          onClick: () => { void copyImage() },
        }, copyState === 'copied' ? h(CheckIcon) : h(CopyIcon), copyLabel) : null)),
    h('div', {
      ref: wrapRef,
      className: zoom === null ? 'dsb-pv-image-wrap' : 'dsb-pv-image-wrap is-zoomed',
      'data-zoom': zoom === null ? 'fit' : String(zoom),
    },
    h('img', {
      className: zoom === null ? 'dsb-pv-image' : 'dsb-pv-image is-zoomed',
      src,
      alt: file.name,
      style: imgStyle,
      onLoad: (event) => {
        if (mediaSrc) onMediaLoaded()
        const w = event.currentTarget?.naturalWidth ?? 0
        const ht = event.currentTarget?.naturalHeight ?? 0
        if (w > 0 && ht > 0) setNatural({ w, h: ht })
      },
      onError: mediaSrc ? onMediaError : undefined,
    })))
}

function MediaFallback({ file, canOpenApp, onOpen, onRevealInFolder, onRetry = null }) {
  return h('div', { className: 'dsb-pv-fallback' },
    h('span', { className: 'dsb-pv-fallback-ico', 'aria-hidden': true }, h(file.kind === 'audio' ? AudioIcon : FileIcon)),
    h('strong', null, file.name),
    h('span', { className: 'dsb-pv-note' }, t('Media format cannot be played in preview')),
    (typeof onRetry === 'function' || canOpenApp || typeof onRevealInFolder === 'function')
      ? h('div', { className: 'dsb-pv-fallback-actions' },
        typeof onRetry === 'function' ? h('button', { type: 'button', className: 'bt-soft', onClick: onRetry }, t('Retry')) : null,
        canOpenApp ? h('button', { type: 'button', className: 'bt-soft', onClick: onOpen }, h(OpenExternalSmallIcon), t('Open in app')) : null,
        typeof onRevealInFolder === 'function' ? h('button', { type: 'button', className: 'bt-soft', onClick: onRevealInFolder }, h(FolderIcon), t('Show in folder')) : null)
      : null)
}

function useMediaErrorRecovery(fileKey, src, onReload) {
  const [failedSrc, setFailedSrc] = useState('')
  const [retryNonce, setRetryNonce] = useState(0)
  const latestSrcRef = useRef(src)
  latestSrcRef.current = src
  const autoRetriedKeyRef = useRef('')
  const recoveringRef = useRef(false)

  const onLoaded = () => {
    autoRetriedKeyRef.current = ''
  }

  const onError = () => {
    if (!src) return
    if (typeof onReload !== 'function' || autoRetriedKeyRef.current === fileKey || recoveringRef.current) {
      setFailedSrc(src)
      return
    }
    autoRetriedKeyRef.current = fileKey
    recoveringRef.current = true
    Promise.resolve()
      .then(() => onReload())
      .catch(() => {})
      .finally(() => {
        recoveringRef.current = false
        if (latestSrcRef.current === src) {
          setFailedSrc(src)
        }
      })
  }

  const onRetry = typeof onReload === 'function'
    ? () => {
        autoRetriedKeyRef.current = fileKey
        setFailedSrc('')
        setRetryNonce(n => n + 1)
        void Promise.resolve().then(() => onReload()).catch(() => {})
      }
    : null

  return { failed: failedSrc === src, mediaKey: `${src}:${retryNonce}`, onLoaded, onError, onRetry }
}

function VideoPreview({ file, canOpenApp, onOpen, onRevealInFolder, onReload = null }) {
  const [meta, setMeta] = useState({ src: '', w: 0, h: 0, duration: '' })
  const src = typeof file?.mediaUrl === 'string' ? file.mediaUrl : ''
  const fileKey = `${file?.root || ''}:${file?.path || file?.name || ''}`
  const { failed, mediaKey, onLoaded, onError, onRetry } = useMediaErrorRecovery(fileKey, src, onReload)

  if (!src || failed) {
    return h(MediaFallback, { file, canOpenApp, onOpen, onRevealInFolder, onRetry })
  }

  const activeMeta = meta.src === src ? meta : { w: 0, h: 0, duration: '' }
  const infoParts = []
  if (activeMeta.w > 0 && activeMeta.h > 0) infoParts.push(`${activeMeta.w} × ${activeMeta.h}`)
  if (activeMeta.duration) infoParts.push(activeMeta.duration)

  return h('div', { className: 'dsb-pv-media-shell' },
    h('div', { className: 'dsb-pv-video-wrap' },
      h('div', { className: 'dsb-pv-video-stage' },
        h('video', {
          key: mediaKey,
          className: 'dsb-pv-video',
          src,
          controls: true,
          playsInline: true,
          preload: 'metadata',
          'aria-label': file.name,
          onLoadedMetadata: (event) => {
            onLoaded()
            const el = event.currentTarget
            setMeta({
              src,
              w: el?.videoWidth ?? 0,
              h: el?.videoHeight ?? 0,
              duration: formatMediaDuration(el?.duration),
            })
          },
          onError,
        }),
        infoParts.length > 0
          ? h('div', { className: 'dsb-pv-media-caption' }, infoParts.join(' · '))
          : null)))
}

function AudioPreview({ file, canOpenApp, onOpen, onRevealInFolder, onReload = null }) {
  const [durationState, setDurationState] = useState({ src: '', duration: '' })
  const src = typeof file?.mediaUrl === 'string' ? file.mediaUrl : ''
  const fileKey = `${file?.root || ''}:${file?.path || file?.name || ''}`
  const { failed, mediaKey, onLoaded, onError, onRetry } = useMediaErrorRecovery(fileKey, src, onReload)

  if (!src || failed) {
    return h(MediaFallback, { file, canOpenApp, onOpen, onRevealInFolder, onRetry })
  }

  const duration = durationState.src === src ? durationState.duration : ''
  const metaParts = []
  if (file.ext) metaParts.push(file.ext.slice(1).toUpperCase())
  if (duration) metaParts.push(duration)
  if (Number.isFinite(file.size)) metaParts.push(fileSizeText(file.size))

  return h('div', { className: 'dsb-pv-audio-wrap' },
    h('div', { className: 'dsb-pv-audio-card' },
      h('div', { className: 'dsb-pv-audio-head' },
        h('span', { className: 'dsb-pv-fallback-ico', 'aria-hidden': true }, h(AudioIcon)),
        h('div', { className: 'dsb-pv-audio-copy' },
          h('strong', { className: 'dsb-pv-audio-name', title: file.name }, file.name),
          metaParts.length > 0 ? h('span', { className: 'dsb-pv-audio-meta' }, metaParts.join(' · ')) : null)),
      h('audio', {
        key: mediaKey,
        className: 'dsb-pv-audio',
        src,
        controls: true,
        preload: 'metadata',
        'aria-label': file.name,
        onLoadedMetadata: (event) => {
          onLoaded()
          setDurationState({ src, duration: formatMediaDuration(event.currentTarget?.duration) })
        },
        onError,
      })))
}

export function HtmlPreviewNotice({ interactive = false } = {}) {
  return h('div', {
    className: interactive ? 'dsb-pv-banner dsb-pv-html-interactive' : 'dsb-pv-banner',
    'data-interactive': interactive ? '' : undefined,
  }, interactive
    ? t('Interactive mode enabled: local scripts run in an isolated sandbox')
    : t('Scripts and external or local resources are blocked in this preview'))
}

export function HtmlPreviewFrame({ html, title, interactive = false }) {
  return h('div', { className: 'dsb-pv-html-wrap' },
    h('iframe', {
      className: 'dsb-pv-frame dsb-pv-html',
      sandbox: interactive ? 'allow-scripts' : '',
      referrerPolicy: 'no-referrer',
      srcDoc: html,
      title,
      'data-interactive': interactive ? '' : undefined,
    }))
}

async function downloadPreviewFile(file) {
  if (!file) return
  const triggerAnchor = (href, filename, revoke = false) => {
    if (typeof document === 'undefined' || !href) return
    const link = document.createElement('a')
    link.href = href
    link.download = filename
    link.click()
    if (revoke && typeof URL?.revokeObjectURL === 'function') {
      setTimeout(() => { URL.revokeObjectURL(href) }, 1000)
    }
  }
  if ((file.kind === 'image' || file.kind === 'svg') && file.base64) {
    const filename = file.name || 'image.png'
    const bridge = typeof window !== 'undefined' ? window.dsBotApp : null
    if (typeof bridge?.saveImage === 'function') {
      try {
        await bridge.saveImage(file.base64, filename)
        return
      } catch { /* fall through to browser download */ }
    }
    const blobUrl = base64ToBlobUrl(file.base64, file.mime)
    if (blobUrl) {
      triggerAnchor(blobUrl, filename, true)
      return
    }
    triggerAnchor(`data:${file.mime || 'application/octet-stream'};base64,${file.base64}`, filename, false)
    return
  }
  if (file.kind === 'pdf' && file.base64) {
    const filename = file.convertedFrom
      ? `${(file.name || 'document').replace(/\.[^.]+$/, '')}.pdf`
      : (file.name || 'document.pdf')
    const blobUrl = base64ToBlobUrl(file.base64, file.mime || 'application/pdf')
    if (blobUrl) triggerAnchor(blobUrl, filename, true)
    return
  }
  if (typeof file.text === 'string' && file.hasMore !== true && file.truncated !== true && typeof URL?.createObjectURL === 'function') {
    try {
      const blobUrl = URL.createObjectURL(new Blob([file.text], { type: file.mime || 'text/plain;charset=utf-8' }))
      triggerAnchor(blobUrl, file.name || 'file.txt', true)
    } catch { /* ignore blob failures in restricted environments */ }
  }
}

/**
 * Multi-format workspace file preview component.
 */
export function FilePreview({
  sessionId = null,
  botId = null,
  requestedPath = '',
  file,
  line = null,
  endLine = null,
  lineNonce = 0,
  loading,
  error,
  onRetry,
  updated = false,
  onReload = null,
  autoRefresh = false,
  onToggleAutoRefresh = null,
  onLoadMore = null,
  loadingMore = false,
  onOpenFile = null,
  onRevealFolder = null,
  onReadArchiveEntry = null,
  embedded = false,
  sideApp = null,
  onOpenInSideApp = null,
  onOpenInDefaultApp = null,
  onRevealInFolder = null,
  openApps = [],
  defaultAppId = null,
  onOpenInApp = null,
}) {
  const [mode, setMode] = useState('preview')
  const [wordWrap, setWordWrap] = useState(readSavedWrap)
  const [copied, setCopied] = useState(false)
  const [interactiveHtml, setInteractiveHtml] = useState(false)
  const [archiveEntry, setArchiveEntry] = useState(null)
  const [archiveEntryLoading, setArchiveEntryLoading] = useState(false)
  const [archiveEntryError, setArchiveEntryError] = useState('')
  const archiveReqRef = useRef(0)
  const copyTimerRef = useRef(0)
  const moreMenu = useAnchoredMenu(216, 'right')
  const closeMoreMenuRef = useRef(moreMenu.close)
  closeMoreMenuRef.current = moreMenu.close
  const htmlPreview = useMemo(
    () => (file?.kind === 'html' ? prepareHtmlPreview(file.text, { interactive: interactiveHtml }) : null),
    [file?.kind, file?.text, interactiveHtml],
  )
  const isTruncatedText = (file?.hasMore === true || file?.truncated === true) && typeof file?.text === 'string'
  const canLoadMore = file?.hasMore === true && typeof file?.text === 'string'
  const isJsonlFile = file?.kind === 'code'
    && !isTruncatedText
    && (file?.ext === '.jsonl' || file?.ext === '.ndjson' || /\.(?:jsonl|ndjson)$/i.test(file?.name || ''))
  const jsonlTable = useMemo(
    () => (isJsonlFile ? parseJsonlTable(file?.text) : null),
    [isJsonlFile, file?.text],
  )
  const isJsonTreeCandidate = file?.kind === 'code'
    && !isJsonlFile
    && !isTruncatedText
    && file?.language === 'json'
    && typeof file?.text === 'string'
    && file.text.length <= 256 * 1024
  const jsonTreeValue = useMemo(
    () => (isJsonTreeCandidate ? tryParseJsonPreview(file?.text) : null),
    [isJsonTreeCandidate, file?.text],
  )

  useEffect(() => {
    const lineTargeted = Number.isInteger(line) && line > 0
    const supportsSource = file?.kind === 'markdown'
      || file?.kind === 'html'
      || file?.kind === 'table'
      || file?.kind === 'svg'
      || file?.kind === 'notebook'
      || file?.kind === 'email'
      || (file?.kind === 'document' && typeof file?.text === 'string')
      || (file?.kind === 'code' && file?.language === 'json')
    setMode(lineTargeted && supportsSource ? 'source' : 'preview')
    setCopied(false)
    setArchiveEntry(null)
    setArchiveEntryLoading(false)
    setArchiveEntryError('')
    archiveReqRef.current += 1
    closeMoreMenuRef.current()
  }, [file?.root, file?.path, file?.kind, line, sessionId, botId])
  useEffect(() => { setInteractiveHtml(false) }, [file?.root, file?.path, sessionId, botId])
  useEffect(() => () => {
    archiveReqRef.current += 1
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
  }, [])

  const openArchiveEntry = useCallback((entryPath) => {
    if (typeof onReadArchiveEntry !== 'function' || !entryPath) return
    const req = archiveReqRef.current + 1
    archiveReqRef.current = req
    setArchiveEntry({ path: entryPath, data: null })
    setArchiveEntryLoading(true)
    setArchiveEntryError('')
    void Promise.resolve(onReadArchiveEntry(entryPath))
      .then((res) => {
        if (archiveReqRef.current !== req) return
        setArchiveEntry({ path: entryPath, data: res })
        setArchiveEntryLoading(false)
      })
      .catch((err) => {
        if (archiveReqRef.current !== req) return
        setArchiveEntryLoading(false)
        setArchiveEntryError(err?.message || String(err))
      })
  }, [onReadArchiveEntry])

  const backToArchive = useCallback(() => {
    archiveReqRef.current += 1
    setArchiveEntry(null)
    setArchiveEntryLoading(false)
    setArchiveEntryError('')
  }, [])

  const defaultApp = openApps.find(app => app.id === defaultAppId) ?? openApps[0] ?? null
  const canOpenApp = (openApps.length > 0 && typeof onOpenInApp === 'function') || typeof onOpenInDefaultApp === 'function'
  const triggerPrimaryOpen = () => {
    if (defaultApp && typeof onOpenInApp === 'function') onOpenInApp(defaultApp.id)
    else onOpenInDefaultApp?.()
  }

  if (loading && !file) {
    return h('div', { className: 'dsb-rp-empty' }, t('Loading…'))
  }
  if (error) {
    const hasActions = Boolean(onRetry || canOpenApp || onRevealInFolder)
    return h('div', { className: 'dsb-rp-error', role: 'alert' },
      h('p', null, error),
      requestedPath
        ? h('div', { className: 'dsb-rp-error-path', title: requestedPath },
          h(MiddleEllipsis, { text: requestedPath, kind: 'path', title: null }))
        : null,
      hasActions
        ? h('div', { className: 'dsb-pv-fallback-actions' },
          onRetry ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: onRetry }, t('Retry')) : null,
          canOpenApp ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: triggerPrimaryOpen }, h(OpenExternalSmallIcon), t('Open in app')) : null,
          onRevealInFolder ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: onRevealInFolder }, h(FolderIcon), t('Show in folder')) : null)
        : null)
  }
  if (!file) {
    return h('div', { className: 'dsb-rp-empty' }, t('Select a file to preview'))
  }

  const canToggleSource = file.kind === 'markdown'
    || file.kind === 'html'
    || file.kind === 'table'
    || (file.kind === 'svg' && Boolean(file.base64))
    || (file.kind === 'notebook' && typeof file.text === 'string')
    || (file.kind === 'email' && typeof file.text === 'string')
    || (file.kind === 'document' && typeof file.text === 'string')
    || jsonTreeValue !== null
    || jsonlTable !== null
  const isCodeView = (file.kind === 'code' && jsonTreeValue === null && jsonlTable === null)
    || file.kind === 'text'
    || (canToggleSource && mode === 'source')
    || (file.kind === 'svg' && !file.base64)
  const canCopyText = typeof file.text === 'string'
  const copy = () => {
    if (!canCopyText) return
    void writeClipboard(file.text).then((ok) => {
      if (!ok) return
      setCopied(true)
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => { copyTimerRef.current = 0; setCopied(false) }, 1200)
    })
  }
  const toggleWrap = () => {
    setWordWrap((cur) => {
      const next = !cur
      writeSavedWrap(next)
      return next
    })
  }

  const loadedBytes = Number.isFinite(file.nextOffset) ? file.nextOffset : null
  const totalBytes = Number.isFinite(file.totalBytes) ? file.totalBytes : (Number.isFinite(file.size) ? file.size : null)

  const canOpenHtmlInBrowser = file.kind === 'html' && mode === 'preview' && typeof onOpenInDefaultApp === 'function'
  const hasAppListOpen = openApps.length > 0 && typeof onOpenInApp === 'function'
  const streamDownloadHref = typeof file.downloadUrl === 'string' && file.downloadUrl.length > 0
    ? file.downloadUrl
    : (typeof file.mediaUrl === 'string' && file.mediaUrl.length > 0 ? file.mediaUrl : '')
  const isMediaStreamDownload = streamDownloadHref.length > 0
  const canBlobDownload = !isMediaStreamDownload && (
    ((file.kind === 'image' || file.kind === 'svg' || file.kind === 'pdf') && Boolean(file.base64))
    || (typeof file.text === 'string' && !isTruncatedText)
  )
  const canDownload = isMediaStreamDownload || canBlobDownload
  const hasAutoRefresh = typeof onToggleAutoRefresh === 'function'
  const hasMoreMenu = !embedded && (canOpenApp || canDownload || hasAutoRefresh)
  const hasTopMenuActions = canOpenApp || canDownload

  const badge = file.convertedFrom ? file.convertedFrom.slice(1).toUpperCase()
    : file.database === true ? 'SQLITE'
      : file.kind === 'spreadsheet' ? (file.ext ? file.ext.slice(1).toUpperCase() : 'XLSX')
        : file.kind === 'document' ? (file.format ? file.format.toUpperCase() : (file.ext ? file.ext.slice(1).toUpperCase() : 'DOC'))
          : file.kind === 'presentation' ? (file.format ? file.format.toUpperCase() : (file.ext ? file.ext.slice(1).toUpperCase() : 'SLIDES'))
            : file.kind === 'notebook' ? 'IPYNB'
              : file.kind === 'email' ? 'EML'
                : file.kind === 'archive' ? (file.format ? file.format.toUpperCase() : 'ARCHIVE')
                  : file.kind === 'font' ? (file.ext ? file.ext.slice(1).toUpperCase() : 'FONT')
                    : (file.kind === 'video' || file.kind === 'audio') ? (file.ext ? file.ext.slice(1).toUpperCase() : file.kind.toUpperCase())
                      : jsonlTable !== null ? 'JSONL'
                        : file.language && file.language !== 'text' ? file.language.toUpperCase()
                          : file.kind === 'table' ? (file.delimiter === '\t' ? 'TSV' : 'CSV')
                            : file.kind.toUpperCase()

  const encodingBadge = typeof file.encoding === 'string' && file.encoding !== '' && file.encoding.toLowerCase() !== 'utf-8'
    ? file.encoding.toUpperCase()
    : ''

  const markdownBaseDir = (() => {
    const rawPath = typeof file?.path === 'string' ? file.path.replace(/\\/g, '/') : ''
    const slash = rawPath.lastIndexOf('/')
    return slash === 0 ? '/' : (slash > 0 ? rawPath.slice(0, slash) : '')
  })()

  const handleMarkdownOpenFile = typeof onOpenFile === 'function'
    ? (target) => {
        const raw = typeof target === 'string' ? target : target?.path
        if (typeof raw !== 'string' || raw.trim() === '') return
        const trimmed = raw.trim()
        const isExplicitExternal = trimmed.startsWith('/') || /^[A-Za-z]:[\\/]/.test(trimmed) || /^~[\\/]/.test(trimmed)
        const resolved = resolveRelativePreviewPath(raw, markdownBaseDir, { confineToBase: file.outsideWorkspace === true })
        if (!resolved) return
        const baseObj = typeof target === 'object' && target !== null ? target : {}
        onOpenFile({
          ...baseObj,
          path: resolved,
          ...(!isExplicitExternal && file.root && !baseObj.root ? { root: file.root } : {}),
          ...(sessionId && !baseObj.sessionId ? { sessionId } : {}),
          ...(botId && !baseObj.botId ? { botId } : {}),
        })
      }
    : undefined

  const handleMarkdownRevealFolder = typeof onRevealFolder === 'function'
    ? (target) => {
        const raw = typeof target === 'string' ? target : target?.path
        if (typeof raw !== 'string') return
        const resolved = resolveRelativePreviewPath(raw, markdownBaseDir, { confineToBase: file.outsideWorkspace === true })
        const fullTarget = file.root && resolved && !resolved.startsWith('/') && !/^[A-Za-z]:\//.test(resolved) && !resolved.startsWith('~/')
          ? `${file.root.replace(/[\\/]+$/, '')}/${resolved}`
          : (resolved || file.root || '')
        onRevealFolder({
          path: fullTarget,
          ...(sessionId ? { sessionId } : {}),
        })
      }
    : undefined

  const sourceLanguage = file.kind === 'markdown' ? 'markdown'
    : file.kind === 'html' || file.kind === 'svg' ? 'xml'
      : file.kind === 'notebook' ? 'json'
        : file.language || ''

  return h('div', { className: 'dsb-pv' },
    !embedded ? h('div', { className: 'dsb-pv-bar' },
      h('span', { className: 'dsb-pv-path', title: file.path || file.name },
        h(MiddleEllipsis, { text: file.path || file.name, kind: 'path', title: null })),
      h('span', { className: 'dsb-pv-meta' },
        file.outsideWorkspace
          ? h('span', { className: 'dsb-pv-badge dsb-pv-badge-outside', title: t('This file is outside the active workspace') }, t('Outside workspace'))
          : null,
        badge ? h('span', { className: 'dsb-pv-badge' }, badge) : null,
        encodingBadge ? h('span', { className: 'dsb-pv-badge' }, encodingBadge) : null,
        Number.isFinite(file.size) ? h('span', null, fileSizeText(file.size)) : null),
      canToggleSource ? h('div', { className: 'dsb-pv-seg', role: 'group' },
        h('button', {
          type: 'button',
          className: 'dsb-pv-seg-btn',
          'aria-pressed': mode === 'preview',
          onClick: () => setMode('preview'),
        }, t('Preview')),
        h('button', {
          type: 'button',
          className: 'dsb-pv-seg-btn',
          'aria-pressed': mode === 'source',
          onClick: () => setMode('source'),
        }, t('Source'))) : null,
      sideApp && typeof onOpenInSideApp === 'function' ? h('button', {
        type: 'button',
        className: 'bt-soft bt-soft-sm dsb-pv-sideapp-btn',
        title: t('Open in {app}', { app: sideApp.title }),
        onClick: onOpenInSideApp,
      }, sideApp.icon ? h(sideApp.icon) : null, sideApp.title) : null,
      file.kind === 'html' && mode === 'preview' ? h('button', {
        type: 'button',
        className: 'bt-soft bt-soft-sm dsb-pv-interactive-btn',
        'aria-pressed': interactiveHtml,
        title: interactiveHtml ? t('Disable interactive scripts') : t('Enable interactive scripts'),
        onClick: () => setInteractiveHtml(v => !v),
      }, t('Interactive')) : null,
      isCodeView ? h('button', {
        type: 'button',
        className: 'bt-icon-btn dsb-pv-wrap-btn',
        'aria-pressed': wordWrap,
        'aria-label': t('Wrap lines'),
        title: t('Wrap lines'),
        onClick: toggleWrap,
      }, h(WrapIcon)) : null,
      canCopyText ? h('button', {
        type: 'button',
        className: 'bt-icon-btn dsb-pv-copy',
        'aria-label': copied ? t('Copied') : t('Copy'),
        title: copied ? t('Copied') : t('Copy'),
        onClick: copy,
      }, copied ? h(CheckIcon) : h(CopyIcon)) : null,
      (onReload || typeof onRevealInFolder === 'function' || hasMoreMenu)
        ? h('div', { className: 'dsb-pv-actions' },
          onReload ? h('button', {
            type: 'button',
            className: 'bt-icon-btn dsb-pv-reload-ico',
            'aria-label': t('Reload'),
            title: t('Reload'),
            disabled: loading === true,
            onClick: onReload,
          }, h(RefreshSmallIcon)) : null,
          typeof onRevealInFolder === 'function' ? h('button', {
            type: 'button',
            className: 'bt-icon-btn dsb-pv-reveal-btn',
            'aria-label': t('Show in folder'),
            title: t('Show in folder'),
            onClick: onRevealInFolder,
          }, h(FolderIcon)) : null,
          hasMoreMenu ? h('button', {
            ref: moreMenu.button,
            type: 'button',
            className: 'bt-icon-btn dsb-pv-more-btn',
            'aria-label': t('More'),
            'aria-haspopup': 'menu',
            'aria-expanded': moreMenu.isOpen,
            title: t('More'),
            onClick: () => { if (moreMenu.isOpen) moreMenu.close(); else moreMenu.open() },
          },
          h(DotsIcon),
          autoRefresh ? h('span', { className: 'dsb-pv-more-dot', 'aria-hidden': true }) : null) : null)
        : null) : null,
    hasMoreMenu ? h(PopoverMenu, {
      menuRef: moreMenu.menu,
      place: moreMenu.shownPlace,
      leaving: moreMenu.leaving,
      label: t('More'),
      className: 'dsb-pv-more-menu',
    },
    canOpenHtmlInBrowser ? h('button', {
      type: 'button',
      role: 'menuitem',
      className: 'bt-menu-item',
      onClick: () => { moreMenu.close(); onOpenInDefaultApp() },
    },
    h(OpenExternalSmallIcon),
    h('span', { className: 'bt-menu-label' }, t('Open in browser'))) : null,
    hasAppListOpen
      ? (openApps.length > 1
        ? h('div', { className: 'dsb-pv-menu-group', role: 'group', 'aria-label': t('Open in app') },
          h('div', { className: 'bt-menu-sub-head' }, t('Open in app')),
          openApps.map(app => h('button', {
            key: app.id,
            type: 'button',
            role: 'menuitem',
            className: 'bt-menu-item',
            'data-app-id': app.id,
            onClick: () => { moreMenu.close(); onOpenInApp(app.id) },
          },
          h(OpenExternalSmallIcon),
          h('span', { className: 'bt-menu-label' }, app.name),
          app.id === defaultApp?.id ? h('span', { className: 'bt-menu-check', 'aria-hidden': true }, h(CheckIcon)) : null)))
        : (defaultApp
          ? h('button', {
            type: 'button',
            role: 'menuitem',
            className: 'bt-menu-item',
            'data-app-id': defaultApp.id,
            onClick: () => { moreMenu.close(); onOpenInApp(defaultApp.id) },
          },
          h(OpenExternalSmallIcon),
          h('span', { className: 'bt-menu-label' }, t('Open in {app}', { app: defaultApp.name })))
          : null))
      : (!canOpenHtmlInBrowser && typeof onOpenInDefaultApp === 'function'
        ? h('button', {
          type: 'button',
          role: 'menuitem',
          className: 'bt-menu-item',
          onClick: () => { moreMenu.close(); onOpenInDefaultApp() },
        },
        h(OpenExternalSmallIcon),
        h('span', { className: 'bt-menu-label' }, t('Open in app')))
        : null),
    canDownload
      ? (isMediaStreamDownload
        ? h('a', {
          role: 'menuitem',
          className: 'bt-menu-item',
          href: streamDownloadHref,
          download: file.name || file.kind,
          onClick: () => { moreMenu.close() },
        },
        h(DownloadIcon),
        h('span', { className: 'bt-menu-label' }, t('Download')))
        : h('button', {
          type: 'button',
          role: 'menuitem',
          className: 'bt-menu-item',
          onClick: () => { moreMenu.close(); void downloadPreviewFile(file) },
        },
        h(DownloadIcon),
        h('span', { className: 'bt-menu-label' }, t('Download'))))
      : null,
    hasAutoRefresh && hasTopMenuActions ? h('div', { className: 'bt-menu-sep', role: 'separator' }) : null,
    hasAutoRefresh ? h('div', {
      className: 'dsb-pv-menu-switch',
      onClick: (event) => {
        if (event.target?.closest?.('button')) return
        onToggleAutoRefresh(!autoRefresh)
      },
    },
    h(RefreshSmallIcon),
    h('span', { className: 'bt-menu-label' }, t('Auto-refresh')),
    h(Switch, {
      className: 'dsb-pv-menu-toggle',
      on: autoRefresh,
      label: t('Auto-refresh'),
      onChange: onToggleAutoRefresh,
    })) : null) : null,
    !embedded && updated && onReload ? h('div', { className: 'dsb-pv-banner dsb-pv-updated', role: 'status' },
      h('button', {
        type: 'button',
        className: 'dsb-pv-reload-btn',
        onClick: onReload,
      }, h(RefreshSmallIcon), h('span', null, t('Updated · Reload')))) : null,
    file.decompressedFrom ? h('div', { className: 'dsb-pv-banner' },
      h('span', null, t('Decompressed from {ext}', { ext: file.decompressedFrom.slice(1).toUpperCase() }))) : null,
    isTruncatedText ? h('div', { className: 'dsb-pv-banner dsb-pv-trunc-bar' },
      h('span', null, canLoadMore && loadedBytes !== null && totalBytes !== null
        ? t('Showing {loaded} of {total}', { loaded: fileSizeText(loadedBytes), total: fileSizeText(totalBytes) })
        : t('File truncated for preview')),
      canLoadMore && typeof onLoadMore === 'function' ? h('button', {
        type: 'button',
        className: 'bt-soft bt-soft-sm dsb-pv-load-more',
        disabled: loadingMore,
        onClick: onLoadMore,
      }, loadingMore ? t('Loading…') : t('Load more')) : null) : null,
    file.kind === 'html' && mode === 'preview' && (interactiveHtml || htmlPreview?.blocked === true)
      ? h(HtmlPreviewNotice, { interactive: interactiveHtml })
      : null,
    h('div', { className: 'dsb-pv-body' },
      canToggleSource && mode === 'source'
        ? h(CodeLines, { text: file.text, language: sourceLanguage, targetLine: line, targetEndLine: endLine, lineNonce, wordWrap, fileKey: file.path || file.name })
        : file.kind === 'markdown'
          ? h('div', { className: 'dsb-pv-md' }, h(MarkdownText, {
            text: file.text,
            labels: { code: { copyLabel: t('Copy'), copiedLabel: t('Copied') } },
            ...(sessionId ? { sessionId } : {}),
            ...(markdownBaseDir ? { imageBaseDir: markdownBaseDir } : {}),
            ...(handleMarkdownOpenFile ? { onOpenFile: handleMarkdownOpenFile } : {}),
            ...(handleMarkdownRevealFolder ? { onRevealFolder: handleMarkdownRevealFolder } : {}),
          }))
          : file.kind === 'table'
            ? h(TablePreview, { text: file.text, delimiter: file.delimiter })
            : file.kind === 'spreadsheet'
              ? h(SpreadsheetPreview, { file })
              : file.kind === 'document'
                ? h(DocumentPreview, { file })
                : file.kind === 'presentation'
                  ? h(PresentationPreview, { file })
                  : file.kind === 'notebook'
                    ? h(NotebookPreview, { file })
                    : file.kind === 'email'
                      ? h(EmailPreview, { file })
                      : file.kind === 'archive'
                        ? h(ArchivePreview, {
                          file,
                          activeEntry: archiveEntry,
                          entryLoading: archiveEntryLoading,
                          entryError: archiveEntryError,
                          onSelectEntry: typeof onReadArchiveEntry === 'function' ? openArchiveEntry : null,
                          onBack: backToArchive,
                          renderEntry: entryFile => h(FilePreview, {
                            sessionId,
                            botId,
                            file: entryFile,
                            loading: false,
                            error: '',
                            embedded: true,
                          }),
                        })
                        : file.kind === 'font'
                          ? h(FontPreview, { file, onReload })
                          : file.kind === 'html'
                            ? (htmlPreview === null
                              ? h('div', { className: 'dsb-pv-html-wrap' }, h('div', { className: 'dsb-rp-empty' }, t('Preview unavailable in this environment')))
                              : h(HtmlPreviewFrame, { html: htmlPreview.html, title: file.name, interactive: interactiveHtml }))
                            : file.kind === 'svg'
                              ? (!file.base64
                                ? h(CodeLines, { text: file.text, language: 'xml', targetLine: line, targetEndLine: endLine, lineNonce, wordWrap, fileKey: file.path || file.name })
                                : h(ImagePreview, { file, onReload }))
                              : file.kind === 'image'
                                ? h(ImagePreview, { file, onReload })
                                : file.kind === 'video'
                                  ? h(VideoPreview, { file, canOpenApp, onOpen: triggerPrimaryOpen, onRevealInFolder, onReload })
                                  : file.kind === 'audio'
                                    ? h(AudioPreview, { file, canOpenApp, onOpen: triggerPrimaryOpen, onRevealInFolder, onReload })
                                    : file.kind === 'pdf'
                                      ? h(PdfPreview, { file, onReload })
                                      : jsonlTable !== null
                                        ? h(JsonlTablePreview, { parsed: jsonlTable })
                                        : jsonTreeValue !== null
                                          ? h(JsonTreePreview, { value: jsonTreeValue })
                                          : file.kind === 'code' || file.kind === 'text'
                                            ? h(CodeLines, { text: file.text, language: file.language || '', targetLine: line, targetEndLine: endLine, lineNonce, wordWrap, fileKey: file.path || file.name })
                                            : file.kind === 'binary'
                                              ? h(BinaryInspectorPreview, { file, canOpenApp, onOpen: triggerPrimaryOpen, onRevealInFolder })
                                              : h('div', { className: 'dsb-pv-fallback' },
                                                h('span', { className: 'dsb-pv-fallback-ico', 'aria-hidden': true }, h(FileIcon)),
                                                h('strong', null, file.name),
                                                h('span', { className: 'dsb-pv-note' },
                                                  file.kind === 'too-large'
                                                    ? t('File too large (max {size})', { size: fileSizeText(file.maxBytes) })
                                                    : file.kind === 'office-unavailable'
                                                      ? officeUnavailableMessage(file.reason)
                                                      : t('Binary file cannot be previewed as text')),
                                                (canOpenApp || typeof onRevealInFolder === 'function')
                                                  ? h('div', { className: 'dsb-pv-fallback-actions' },
                                                    canOpenApp ? h('button', { type: 'button', className: 'bt-soft', onClick: triggerPrimaryOpen }, h(OpenExternalSmallIcon), t('Open in app')) : null,
                                                    typeof onRevealInFolder === 'function' ? h('button', { type: 'button', className: 'bt-soft', onClick: onRevealInFolder }, h(FolderIcon), t('Show in folder')) : null)
                                                  : null)))
}
