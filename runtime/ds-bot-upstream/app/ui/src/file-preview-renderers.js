// Rich multi-format preview renderers for the workspace right panel:
//   - DocumentPreview (.docx, .odt, .rtf, .epub)
//   - PresentationPreview (.pptx, .odp)
//   - NotebookPreview (.ipynb)
//   - EmailPreview (.eml)
//   - ArchivePreview (.zip, .tar, .tar.gz, .tgz, .jar, .whl, .vsix, ...)
//   - FontPreview (.ttf, .otf, .woff, .woff2)
//   - JsonTreePreview (.json) & JsonlTablePreview (.jsonl / .ndjson)
//   - BinaryInspectorPreview (magic-sniffed badge + bounded Hex & ASCII dump)
import { createElement as h, useEffect, useMemo, useRef, useState } from 'react'
import { fileSizeText, MarkdownText, writeClipboard } from '../../../ds-bot/src/client/dsh-primitives.js'
import { dateLocale, t } from '../../../ds-bot/src/client/i18n.js'
import { CheckIcon, ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon, CopyIcon, FileIcon, FolderIcon } from '../../../ds-bot/src/client/icons.js'
import { renderTokenList, useHighlightedLines } from './code-highlight.js'
import { prepareHtmlPreview } from './html-preview.js'

const MAX_JSON_TREE_NODES = 2_000
const MAX_NOTEBOOK_CELL_LINES = 400
const MAX_JSONL_ROWS = 500
const MAX_JSONL_COLS = 40
const FONT_SAMPLE_SIZES = [13, 18, 26, 36]
const DEFAULT_FONT_SAMPLE = 'The quick brown fox jumps over the lazy dog · 敏捷的棕色狐狸跳过懒狗 0123456789'

const LockSmallIcon = () => h('svg', {
  width: 13, height: 13, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor',
  strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
}, h('rect', { x: 4.5, y: 9, width: 11, height: 7.5, rx: 1.8 }), h('path', { d: 'M7 9V6.8a3 3 0 0 1 6 0V9' }))

const OpenExternalIcon = () => h('svg', {
  width: 14, height: 14, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor',
  strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
}, h('path', { d: 'M11 4h5v5' }), h('path', { d: 'M16 4l-7 7' }), h('path', { d: 'M15 11.5V15a1.5 1.5 0 0 1-1.5 1.5h-8A1.5 1.5 0 0 1 4 15V6.5A1.5 1.5 0 0 1 5.5 5H9' }))

// ---- Shared inline rich-text run renderer ----

function renderRuns(runs, keyPrefix = 'r') {
  if (!Array.isArray(runs) || runs.length === 0) return null
  return runs.map((run, idx) => {
    if (!run || typeof run.text !== 'string' || run.text === '') return null
    let node = run.text
    if (run.code) node = h('code', { className: 'dsb-pv-doc-code' }, node)
    if (run.bold) node = h('strong', null, node)
    if (run.italic) node = h('em', null, node)
    if (run.underline) node = h('u', null, node)
    if (run.strike) node = h('del', null, node)
    if (run.href && /^(?:https?:\/\/|mailto:)/i.test(run.href)) {
      node = h('a', {
        className: 'dsb-pv-doc-link',
        href: run.href,
        target: '_blank',
        rel: 'noopener noreferrer',
      }, node)
    }
    return h('span', { key: `${keyPrefix}:${idx}` }, node)
  })
}

// ---- DocumentPreview (.docx, .odt, .rtf, .epub) ----

export function DocumentPreview({ file }) {
  const blocks = Array.isArray(file?.blocks) ? file.blocks : []
  const notes = Array.isArray(file?.notes) ? file.notes : []
  const comments = Array.isArray(file?.comments) ? file.comments : []

  if (blocks.length === 0 && !file?.title) {
    return h('div', { className: 'dsb-rp-empty' }, t('Empty file'))
  }

  // Group consecutive list-item blocks into semantic ul/ol elements.
  const elements = []
  let i = 0
  while (i < blocks.length) {
    const block = blocks[i]
    if (!block) { i += 1; continue }
    if (block.type === 'list-item') {
      const ordered = block.ordered === true
      const items = []
      const start = i
      while (i < blocks.length && blocks[i]?.type === 'list-item' && Boolean(blocks[i].ordered) === ordered) {
        const item = blocks[i]
        const lvl = Math.min(4, Math.max(0, Number(item.level) || 0))
        items.push(h('li', {
          key: `li:${i}`,
          style: lvl > 0 ? { marginLeft: `${lvl * 16}px` } : undefined,
        }, renderRuns(item.runs, `b${i}`)))
        i += 1
      }
      elements.push(h(ordered ? 'ol' : 'ul', { key: `list:${start}`, className: 'dsb-pv-doc-list' }, items))
      continue
    }
    if (block.type === 'heading') {
      const level = Math.min(6, Math.max(1, Number(block.level) || 1))
      elements.push(h(`h${level}`, { key: `h:${i}`, className: `dsb-pv-doc-h dsb-pv-doc-h${level}` }, renderRuns(block.runs, `b${i}`)))
    } else if (block.type === 'quote') {
      elements.push(h('blockquote', { key: `q:${i}`, className: 'dsb-pv-doc-quote' }, renderRuns(block.runs, `b${i}`)))
    } else if (block.type === 'hr') {
      elements.push(h('hr', { key: `hr:${i}`, className: 'dsb-pv-doc-hr' }))
    } else if (block.type === 'image' && typeof block.src === 'string' && block.src.startsWith('data:image/')) {
      elements.push(h('figure', { key: `img:${i}`, className: 'dsb-pv-doc-fig' },
        h('img', { src: block.src, alt: block.alt || '', className: 'dsb-pv-doc-img' })))
    } else if (block.type === 'table' && Array.isArray(block.rows) && block.rows.length > 0) {
      const [headRow, ...bodyRows] = block.rows
      elements.push(h('div', { key: `tbl:${i}`, className: 'dsb-pv-doc-tbl-wrap' },
        h('table', { className: 'dsb-pv-table dsb-pv-doc-tbl' },
          h('thead', null, h('tr', null, headRow.map((cell, cIdx) => h('th', {
            key: cIdx,
            colSpan: cell?.colSpan > 1 ? cell.colSpan : undefined,
          }, cell?.text ?? '')))),
          bodyRows.length > 0
            ? h('tbody', null, bodyRows.map((row, rIdx) => h('tr', { key: rIdx },
              row.map((cell, cIdx) => h('td', {
                key: cIdx,
                colSpan: cell?.colSpan > 1 ? cell.colSpan : undefined,
              }, cell?.text ?? '')))))
            : null),
        block.truncated ? h('p', { className: 'dsb-pv-note' }, t('Preview truncated for size')) : null))
    } else if (block.type === 'paragraph') {
      elements.push(h('p', { key: `p:${i}`, className: 'dsb-pv-doc-p' }, renderRuns(block.runs, `b${i}`)))
    }
    i += 1
  }

  return h('div', { className: 'dsb-pv-doc-shell' },
    (file.previewMode === 'native' || file.truncated)
      ? h('div', { className: 'dsb-pv-banner' },
        h('span', null, [
          file.previewMode === 'native' ? t('Text and layout preview') : null,
          file.truncated ? t('Preview truncated for size') : null,
        ].filter(Boolean).join(' · ')))
      : null,
    h('div', { className: 'dsb-pv-doc' },
      h('article', { className: 'dsb-pv-doc-inner' },
        (file.title || file.author)
          ? h('header', { className: 'dsb-pv-doc-head' },
            file.title ? h('h1', { className: 'dsb-pv-doc-title' }, file.title) : null,
            file.author ? h('div', { className: 'dsb-pv-doc-author' }, file.author) : null)
          : null,
        elements,
        notes.length > 0
          ? h('section', { className: 'dsb-pv-doc-foot' },
            h('h4', { className: 'dsb-pv-doc-foot-title' }, t('Footnotes')),
            h('ol', { className: 'dsb-pv-doc-notes' },
              notes.map((note, idx) => h('li', { key: note.id || idx }, note.text))))
          : null,
        comments.length > 0
          ? h('section', { className: 'dsb-pv-doc-foot' },
            h('h4', { className: 'dsb-pv-doc-foot-title' }, t('Comments')),
            h('ul', { className: 'dsb-pv-doc-notes' },
              comments.map((cm, idx) => h('li', { key: cm.id || idx },
                cm.author ? h('strong', null, `${cm.author}: `) : null,
                cm.text))))
          : null)))
}

// ---- PresentationPreview (.pptx, .odp) ----

export function PresentationPreview({ file }) {
  const slides = Array.isArray(file?.slides) ? file.slides : []
  const [activeSlide, setActiveSlide] = useState(0)
  const slideRefs = useRef([])

  useEffect(() => { setActiveSlide(0) }, [file?.path])

  if (slides.length === 0) return h('div', { className: 'dsb-rp-empty' }, t('Empty file'))

  const safeIdx = Math.min(Math.max(0, activeSlide), slides.length - 1)
  const jumpTo = (nextIdx) => {
    const clamped = Math.min(Math.max(0, nextIdx), slides.length - 1)
    setActiveSlide(clamped)
    slideRefs.current[clamped]?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
  }

  return h('div', { className: 'dsb-pv-pres-shell' },
    h('div', { className: 'dsb-pv-banner dsb-pv-pres-bar' },
      h('span', null, [
        t('Slide {current} of {total}', { current: safeIdx + 1, total: file.totalSlides ?? slides.length }),
        file.truncated ? t('Preview truncated for size') : null,
      ].filter(Boolean).join(' · ')),
      h('div', { className: 'dsb-pv-pres-nav', role: 'group', 'aria-label': t('Slides') },
        h('button', {
          type: 'button',
          className: 'bt-icon-btn dsb-pv-zoom-btn',
          'aria-label': t('Previous slide'),
          title: t('Previous slide'),
          disabled: safeIdx <= 0,
          onClick: () => jumpTo(safeIdx - 1),
        }, h(ChevronLeftIcon)),
        h('button', {
          type: 'button',
          className: 'bt-icon-btn dsb-pv-zoom-btn',
          'aria-label': t('Next slide'),
          title: t('Next slide'),
          disabled: safeIdx >= slides.length - 1,
          onClick: () => jumpTo(safeIdx + 1),
        }, h(ChevronRightIcon)))),
    h('div', { className: 'dsb-pv-pres-deck' },
      slides.map((slide, idx) => h('section', {
        key: slide.index ?? idx,
        ref: (el) => { slideRefs.current[idx] = el },
        className: 'dsb-pv-slide',
        'data-active': idx === safeIdx ? '' : undefined,
        onClick: () => setActiveSlide(idx),
      },
      h('div', { className: 'dsb-pv-slide-head' },
        h('span', { className: 'dsb-pv-slide-num' }, String(slide.index ?? idx + 1).padStart(2, '0')),
        slide.title ? h('h3', { className: 'dsb-pv-slide-title' }, slide.title) : null,
        slide.hidden ? h('span', { className: 'dsb-pv-badge' }, t('Hidden')) : null),
      h('div', { className: 'dsb-pv-slide-body' },
        (slide.items ?? []).map((item, itemIdx) => {
          if (item.type === 'subtitle') {
            return h('p', { key: itemIdx, className: 'dsb-pv-slide-sub' }, renderRuns(item.runs, `s${idx}i${itemIdx}`))
          }
          if (item.type === 'table' && Array.isArray(item.rows) && item.rows.length > 0) {
            const [head, ...body] = item.rows
            return h('div', { key: itemIdx, className: 'dsb-pv-doc-tbl-wrap' },
              h('table', { className: 'dsb-pv-table dsb-pv-doc-tbl' },
                h('thead', null, h('tr', null, head.map((c, ci) => h('th', { key: ci }, c)))),
                body.length > 0
                  ? h('tbody', null, body.map((r, ri) => h('tr', { key: ri }, r.map((c, ci) => h('td', { key: ci }, c)))))
                  : null))
          }
          const lvl = Math.min(4, Math.max(0, Number(item.level) || 0))
          return h('div', {
            key: itemIdx,
            className: 'dsb-pv-slide-line',
            style: lvl > 0 ? { paddingLeft: `${lvl * 14}px` } : undefined,
          }, renderRuns(item.runs, `s${idx}i${itemIdx}`))
        }),
        (slide.images ?? []).length > 0
          ? h('div', { className: 'dsb-pv-slide-imgs' },
            slide.images.map((img, imIdx) => (typeof img?.src === 'string' && img.src.startsWith('data:image/')
              ? h('img', { key: imIdx, src: img.src, alt: img.alt || '', className: 'dsb-pv-doc-img' })
              : null)))
          : null,
        !slide.title && (slide.items ?? []).length === 0 && (slide.images ?? []).length === 0
          ? h('span', { className: 'dsb-pv-slide-empty' }, t('Empty slide'))
          : null),
      slide.notes
        ? h('div', { className: 'dsb-pv-slide-notes' },
          h('span', { className: 'dsb-pv-slide-notes-label' }, t('Speaker notes')),
          h('p', null, slide.notes))
        : null))))
}

// ---- NotebookPreview (.ipynb) ----

function NotebookCodeCell({ cell, language }) {
  const { visibleLines, visibleText, truncatedLines, totalLines } = useMemo(() => {
    const allLines = String(cell.source ?? '').split(/\r?\n/)
    if (allLines.length <= MAX_NOTEBOOK_CELL_LINES) {
      return { visibleLines: allLines, visibleText: String(cell.source ?? ''), truncatedLines: false, totalLines: allLines.length }
    }
    const sliced = allLines.slice(0, MAX_NOTEBOOK_CELL_LINES)
    return { visibleLines: sliced, visibleText: sliced.join('\n'), truncatedLines: true, totalLines: allLines.length }
  }, [cell.source])
  const highlighted = useHighlightedLines(visibleText, language)
  return h('div', { className: 'dsb-pv-nb-code-wrap' },
    h('pre', { className: highlighted ? 'dsb-pv-nb-code hljs' : 'dsb-pv-nb-code' },
      visibleLines.map((line, idx) => {
        const tokens = highlighted?.[idx]
        return h('div', { key: idx, className: 'dsb-pv-nb-code-line' },
          tokens && tokens.length > 0 ? renderTokenList(tokens, `c${idx}`) : (line || '\u00a0'))
      })),
    truncatedLines
      ? h('div', { className: 'dsb-pv-note' }, t('Showing first {shown} of {total}', { shown: String(MAX_NOTEBOOK_CELL_LINES), total: String(totalLines) }))
      : null)
}

function NotebookHtmlOutput({ html, title }) {
  const sanitized = useMemo(() => prepareHtmlPreview(html, { interactive: false }), [html])
  if (!sanitized) return null
  return h('iframe', {
    className: 'dsb-pv-nb-html',
    sandbox: '',
    referrerPolicy: 'no-referrer',
    srcDoc: sanitized.html,
    title,
  })
}

export function NotebookPreview({ file }) {
  const cells = Array.isArray(file?.cells) ? file.cells : []
  if (cells.length === 0) return h('div', { className: 'dsb-rp-empty' }, t('Empty file'))

  const lang = file.language || 'python'
  const metaParts = [
    file.kernelName || lang.toUpperCase(),
    t('{count} cells', { count: file.totalCells ?? cells.length }),
    file.truncated ? t('Preview truncated for size') : null,
  ].filter(Boolean)

  return h('div', { className: 'dsb-pv-nb-shell' },
    h('div', { className: 'dsb-pv-banner' }, h('span', null, metaParts.join(' · '))),
    h('div', { className: 'dsb-pv-nb-list' },
      cells.map((cell, idx) => {
        if (cell.type === 'markdown') {
          return h('div', { key: idx, className: 'dsb-pv-nb-cell is-md' },
            h(MarkdownText, {
              text: cell.source || '',
              labels: { code: { copyLabel: t('Copy'), copiedLabel: t('Copied') } },
            }))
        }
        if (cell.type === 'raw') {
          return h('div', { key: idx, className: 'dsb-pv-nb-cell is-raw' },
            h('pre', { className: 'dsb-pv-nb-raw' }, cell.source || ''))
        }
        const execLabel = Number.isInteger(cell.executionCount) ? `[${cell.executionCount}]` : '[ ]'
        return h('div', { key: idx, className: 'dsb-pv-nb-cell is-code' },
          h('div', { className: 'dsb-pv-nb-in' },
            h('span', { className: 'dsb-pv-nb-count' }, execLabel),
            h(NotebookCodeCell, { cell, language: lang })),
          Array.isArray(cell.outputs) && cell.outputs.length > 0
            ? h('div', { className: 'dsb-pv-nb-outs' },
              cell.outputs.map((out, oIdx) => {
                if (out.type === 'stream') {
                  return h('pre', {
                    key: oIdx,
                    className: out.name === 'stderr' ? 'dsb-pv-nb-out is-err' : 'dsb-pv-nb-out',
                  }, out.text)
                }
                if (out.type === 'error') {
                  return h('pre', { key: oIdx, className: 'dsb-pv-nb-out is-err' },
                    out.traceback || `${out.ename}: ${out.evalue}`)
                }
                if (out.type === 'image' && typeof out.src === 'string' && out.src.startsWith('data:image/')) {
                  return h('div', { key: oIdx, className: 'dsb-pv-nb-out is-img' },
                    h('img', { src: out.src, alt: `Output ${oIdx + 1}`, className: 'dsb-pv-doc-img' }))
                }
                if (out.type === 'html') {
                  return h('div', { key: oIdx, className: 'dsb-pv-nb-out is-html' },
                    h(NotebookHtmlOutput, { html: out.html, title: `${file.name || 'notebook'} output ${idx + 1}` }))
                }
                if (out.type === 'markdown') {
                  return h('div', { key: oIdx, className: 'dsb-pv-nb-out is-md' },
                    h(MarkdownText, { text: out.text || '' }))
                }
                return h('pre', { key: oIdx, className: 'dsb-pv-nb-out' }, out.text || '')
              }))
            : null)
      })))
}

// ---- EmailPreview (.eml) ----

function formatEmailDate(iso) {
  if (!iso) return ''
  try {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return iso
    return d.toLocaleString(dateLocale(), { dateStyle: 'medium', timeStyle: 'short' })
  } catch {
    return iso
  }
}

export function EmailPreview({ file }) {
  const htmlDoc = useMemo(
    () => (file?.html ? prepareHtmlPreview(file.html, { interactive: false }) : null),
    [file?.html],
  )
  const attachments = Array.isArray(file?.attachments) ? file.attachments : []
  const formattedDate = formatEmailDate(file?.date)

  return h('div', { className: 'dsb-pv-eml-shell' },
    h('div', { className: 'dsb-pv-eml-head' },
      h('h2', { className: 'dsb-pv-eml-subject' }, file.subject || t('(No subject)')),
      h('dl', { className: 'dsb-pv-eml-meta' },
        file.from ? [h('dt', { key: 'f-k' }, t('From')), h('dd', { key: 'f-v' }, file.from)] : null,
        file.to ? [h('dt', { key: 't-k' }, t('To')), h('dd', { key: 't-v' }, file.to)] : null,
        file.cc ? [h('dt', { key: 'c-k' }, t('Cc')), h('dd', { key: 'c-v' }, file.cc)] : null,
        formattedDate ? [h('dt', { key: 'd-k' }, t('Date')), h('dd', { key: 'd-v' }, formattedDate)] : null),
      attachments.length > 0
        ? h('div', { className: 'dsb-pv-eml-atts' },
          attachments.map((att, idx) => h('span', { key: idx, className: 'dsb-pv-eml-att' },
            h(FileIcon),
            h('span', { className: 'dsb-pv-eml-att-name', title: att.name }, att.name),
            Number.isFinite(att.size) ? h('span', { className: 'dsb-pv-eml-att-size' }, fileSizeText(att.size)) : null)))
        : null),
    htmlDoc?.blocked
      ? h('div', { className: 'dsb-pv-banner' }, t('Scripts and external or local resources are blocked in this preview'))
      : null,
    htmlDoc
      ? h('div', { className: 'dsb-pv-html-wrap' },
        h('iframe', {
          className: 'dsb-pv-frame dsb-pv-html',
          sandbox: '',
          referrerPolicy: 'no-referrer',
          srcDoc: htmlDoc.html,
          title: file.subject || file.name,
        }))
      : h('div', { className: 'dsb-pv-eml-text' }, file.bodyText || t('Empty file')))
}

// ---- ArchivePreview (.zip, .tar, .tgz, .tar.gz, .jar, .whl, .vsix, ...) ----

export function ArchivePreview({
  file,
  activeEntry = null,
  entryLoading = false,
  entryError = '',
  onSelectEntry = null,
  onBack = null,
  renderEntry = null,
}) {
  const [filter, setFilter] = useState('')
  useEffect(() => { setFilter('') }, [file?.path])

  const entries = useMemo(() => (Array.isArray(file?.entries) ? file.entries : []), [file?.entries])
  const needle = filter.trim().toLowerCase()
  const visible = useMemo(
    () => (needle === '' ? entries : entries.filter(e => e.path.toLowerCase().includes(needle))),
    [entries, needle],
  )

  if (activeEntry) {
    return h('div', { className: 'dsb-pv-arc-shell' },
      h('div', { className: 'dsb-pv-banner dsb-pv-arc-crumb' },
        h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm dsb-pv-arc-back',
          onClick: onBack,
        }, h(ChevronLeftIcon), t('Back to archive')),
        h('span', { className: 'dsb-pv-arc-entry-path', title: activeEntry.path }, activeEntry.path)),
      entryLoading
        ? h('div', { className: 'dsb-rp-empty' }, t('Loading…'))
        : entryError
          ? h('div', { className: 'dsb-rp-error', role: 'alert' }, h('p', null, entryError))
          : activeEntry.data && typeof renderEntry === 'function'
            ? h('div', { className: 'dsb-pv-arc-entry-body' }, renderEntry(activeEntry.data))
            : null)
  }

  const summaryParts = [
    t('{count} files', { count: file.fileCount ?? entries.filter(e => e.kind !== 'dir').length }),
    Number.isFinite(file.totalUncompressedSize) ? fileSizeText(file.totalUncompressedSize) : null,
    file.truncated ? t('Preview truncated for size') : null,
  ].filter(Boolean)

  return h('div', { className: 'dsb-pv-arc-shell' },
    h('div', { className: 'dsb-pv-banner dsb-pv-arc-bar' },
      h('span', null, summaryParts.join(' · ')),
      entries.length > 8
        ? h('input', {
          type: 'search',
          className: 'bt-input dsb-pv-arc-filter',
          value: filter,
          placeholder: t('Filter files…'),
          'aria-label': t('Filter files…'),
          onChange: e => setFilter(e.target.value),
        })
        : null),
    visible.length === 0
      ? h('div', { className: 'dsb-rp-empty' }, entries.length === 0 ? t('Empty archive') : t('No matching files'))
      : h('div', { className: 'dsb-pv-arc-list', role: 'list' },
        visible.map((entry) => {
          const isDir = entry.kind === 'dir'
          const clickable = !isDir && entry.previewable === true && typeof onSelectEntry === 'function'
          return h(clickable ? 'button' : 'div', {
            key: entry.path,
            role: 'listitem',
            type: clickable ? 'button' : undefined,
            className: clickable ? 'dsb-pv-arc-row is-clickable' : 'dsb-pv-arc-row',
            onClick: clickable ? () => onSelectEntry(entry.path) : undefined,
          },
          h('span', { className: 'dsb-pv-arc-ico', 'aria-hidden': true },
            isDir ? h(FolderIcon) : (entry.encrypted ? h(LockSmallIcon) : h(FileIcon))),
          h('span', { className: 'dsb-pv-arc-path', title: entry.path }, entry.path),
          !isDir && Number.isFinite(entry.size)
            ? h('span', { className: 'dsb-pv-arc-size' }, fileSizeText(entry.size))
            : null)
        })))
}

// ---- FontPreview (.ttf, .otf, .woff, .woff2) ----

let nextFontId = 1
const SAFE_MEDIA_FONT_RE = /^api\/bot\/workspace-media\?token=[A-Za-z0-9_%-]+$/

function decodeFontBase64(base64) {
  if (typeof base64 !== 'string' || base64 === '' || !/^[A-Za-z0-9+/=\s]+$/.test(base64)) return null
  try {
    if (typeof Uint8Array.fromBase64 === 'function') {
      return Uint8Array.fromBase64(base64.replace(/\s+/g, ''))
    }
    if (typeof atob !== 'function') return null
    const bin = atob(base64.replace(/\s+/g, ''))
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i)
    return out
  } catch {
    return null
  }
}

export function FontPreview({ file, onReload = null }) {
  const [sampleText, setSampleText] = useState(DEFAULT_FONT_SAMPLE)
  const [status, setStatus] = useState('loading') // 'loading' | 'ready' | 'error'
  const [familyName, setFamilyName] = useState('')
  const retriedKeyRef = useRef('')
  const onReloadRef = useRef(onReload)
  onReloadRef.current = onReload

  useEffect(() => {
    if (typeof globalThis.FontFace !== 'function' || typeof document === 'undefined' || !document.fonts) {
      setStatus('error')
      return undefined
    }
    let fontSource = null
    if (file?.base64) {
      fontSource = decodeFontBase64(file.base64)
    } else if (typeof file?.mediaUrl === 'string' && SAFE_MEDIA_FONT_RE.test(file.mediaUrl)) {
      const escaped = file.mediaUrl.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
      fontSource = `url("${escaped}")`
    }
    if (!fontSource) {
      setStatus('error')
      return undefined
    }
    let alive = true
    const fileKey = `${file?.root || ''}:${file?.path || file?.name || ''}`
    const family = `dsb-pv-font-${nextFontId++}`
    setStatus('loading')
    setFamilyName('')
    let face = null
    try {
      face = new globalThis.FontFace(family, fontSource)
      void face.load().then((loaded) => {
        if (!alive) return
        retriedKeyRef.current = ''
        document.fonts.add(loaded)
        setFamilyName(family)
        setStatus('ready')
      }).catch(() => {
        if (!alive) return
        if (file?.mediaUrl && typeof onReloadRef.current === 'function' && retriedKeyRef.current !== fileKey) {
          retriedKeyRef.current = fileKey
          void Promise.resolve(onReloadRef.current()).catch(() => {
            if (alive) setStatus('error')
          })
          return
        }
        setStatus('error')
      })
    } catch {
      setStatus('error')
    }
    return () => {
      alive = false
      if (face && document?.fonts) {
        try { document.fonts.delete(face) } catch { /* ignore */ }
      }
    }
  }, [file?.root, file?.path, file?.name, file?.base64, file?.mediaUrl, file?.mime])

  if (status === 'error') {
    return h('div', { className: 'dsb-rp-empty' }, t('Font cannot be rendered in preview'))
  }

  const fontStyle = familyName ? { fontFamily: `"${familyName}", sans-serif` } : undefined

  return h('div', { className: 'dsb-pv-font-shell' },
    h('div', { className: 'dsb-pv-banner dsb-pv-font-bar' },
      h('input', {
        type: 'text',
        className: 'bt-input dsb-pv-font-input',
        value: sampleText,
        'aria-label': t('Preview text'),
        placeholder: t('Type to preview font…'),
        onChange: e => setSampleText(e.target.value),
      })),
    status === 'loading'
      ? h('div', { className: 'dsb-rp-empty' }, t('Loading…'))
      : h('div', { className: 'dsb-pv-font-body' },
        FONT_SAMPLE_SIZES.map(px => h('div', { key: px, className: 'dsb-pv-font-row' },
          h('span', { className: 'dsb-pv-font-sz' }, `${px}px`),
          h('div', {
            className: 'dsb-pv-font-sample',
            style: { ...fontStyle, fontSize: `${px}px` },
          }, sampleText || DEFAULT_FONT_SAMPLE))),
        h('div', { className: 'dsb-pv-font-glyphs', style: fontStyle },
          h('div', null, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'),
          h('div', null, 'abcdefghijklmnopqrstuvwxyz'),
          h('div', null, '0123456789 !@#$%^&*()_+-=[]{}|;:\'",.<>?/'))))
}

// ---- Structured JSON Tree & JSONL Table Previews ----

export function tryParseJsonPreview(text) {
  if (typeof text !== 'string' || text.trim() === '') return null
  try {
    const value = JSON.parse(text)
    if (value !== null && typeof value === 'object') return value
    return null
  } catch {
    return null
  }
}

export function parseJsonlTable(text, maxRows = MAX_JSONL_ROWS, maxCols = MAX_JSONL_COLS) {
  if (typeof text !== 'string' || text.trim() === '') return null
  const lines = text.split(/\r?\n/)
  const records = []
  const colOrder = []
  const colSet = new Set()
  let truncatedRows = false

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (trimmed === '') continue
    let item
    try {
      item = JSON.parse(trimmed)
    } catch {
      return null
    }
    if (records.length >= maxRows) {
      truncatedRows = true
      break
    }
    if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
      for (const key of Object.keys(item)) {
        if (!colSet.has(key) && colOrder.length < maxCols) {
          colSet.add(key)
          colOrder.push(key)
        }
      }
      records.push(item)
    } else {
      if (!colSet.has('value') && colOrder.length < maxCols) {
        colSet.add('value')
        colOrder.push('value')
      }
      records.push({ value: item })
    }
  }
  if (records.length === 0 || colOrder.length === 0) return null
  const formatVal = (v) => {
    if (v === undefined) return ''
    if (v === null) return 'null'
    if (typeof v === 'string') return v
    if (typeof v === 'number' || typeof v === 'boolean') return String(v)
    try { return JSON.stringify(v) } catch { return String(v) }
  }
  const rows = records.map(rec => colOrder.map(k => formatVal(rec[k])))
  return { headers: colOrder, rows, truncatedRows }
}

function jsonChildPath(parent, key) {
  return `${parent}[${JSON.stringify(String(key))}]`
}

function buildJsonTreeModel(rootValue, collapsed, maxNodes = MAX_JSON_TREE_NODES) {
  let count = 0
  let hitCap = false

  const visit = (name, value, depth, path) => {
    if (count >= maxNodes) {
      hitCap = true
      return null
    }
    count += 1
    const isObj = value !== null && typeof value === 'object'
    if (!isObj) {
      return { kind: 'leaf', name, value, depth, path }
    }
    const isArr = Array.isArray(value)
    const entries = isArr ? value.map((v, i) => [String(i), v]) : Object.entries(value)
    const isCollapsed = collapsed.has(path)
    const children = []
    if (!isCollapsed) {
      for (const [k, v] of entries) {
        const child = visit(isArr ? `[${k}]` : k, v, depth + 1, jsonChildPath(path, k))
        if (!child) break
        children.push(child)
      }
    }
    return {
      kind: 'branch',
      name,
      depth,
      path,
      isCollapsed,
      summary: isArr ? `[${entries.length}]` : `{${entries.length}}`,
      children,
    }
  }

  const root = visit(undefined, rootValue, 0, '$')
  return { root, hitCap }
}

function renderJsonTreeNode(node, onToggle, onCopyValue) {
  if (!node) return null
  const keyLabel = node.name !== undefined ? h('span', { className: 'dsb-pv-json-key' }, `${node.name}: `) : null
  if (node.kind === 'leaf') {
    const value = node.value
    const valCls = value === null
      ? 'dsb-pv-json-null'
      : typeof value === 'string'
        ? 'dsb-pv-json-str'
        : typeof value === 'number'
          ? 'dsb-pv-json-num'
          : 'dsb-pv-json-bool'
    const formatted = typeof value === 'string' ? JSON.stringify(value) : String(value)
    return h('div', {
      key: node.path,
      className: 'dsb-pv-json-leaf',
      style: { paddingLeft: `${node.depth * 14 + 16}px` },
      onClick: () => onCopyValue(typeof value === 'string' ? value : formatted),
      title: t('Click to copy'),
    }, keyLabel, h('span', { className: valCls }, formatted))
  }
  return h('div', { key: node.path, className: 'dsb-pv-json-branch' },
    h('button', {
      type: 'button',
      className: 'dsb-pv-json-toggle',
      style: { paddingLeft: `${node.depth * 14}px` },
      'aria-expanded': !node.isCollapsed,
      onClick: () => onToggle(node.path),
    },
    h('span', { className: 'dsb-pv-json-chev', 'aria-hidden': true }, node.isCollapsed ? h(ChevronRightIcon) : h(ChevronDownIcon)),
    keyLabel,
    h('span', { className: 'dsb-pv-json-meta' }, node.summary)),
    !node.isCollapsed ? node.children.map(child => renderJsonTreeNode(child, onToggle, onCopyValue)) : null)
}

function collectCollapsiblePaths(value, path = '$', depth = 0, minDepth = 0, out = new Set(), limit = { n: 0 }) {
  if (limit.n >= MAX_JSON_TREE_NODES || value === null || typeof value !== 'object') return out
  limit.n += 1
  if (depth >= minDepth) out.add(path)
  const items = Array.isArray(value) ? value.map((v, i) => [String(i), v]) : Object.entries(value)
  for (const [k, v] of items) {
    if (limit.n >= MAX_JSON_TREE_NODES) break
    if (v !== null && typeof v === 'object') {
      collectCollapsiblePaths(v, jsonChildPath(path, k), depth + 1, minDepth, out, limit)
    }
  }
  return out
}

export function JsonTreePreview({ value }) {
  const [collapsed, setCollapsed] = useState(() => collectCollapsiblePaths(value, '$', 0, 2))
  const [copiedNotice, setCopiedNotice] = useState(false)
  const timerRef = useRef(0)

  useEffect(() => {
    setCollapsed(collectCollapsiblePaths(value, '$', 0, 2))
  }, [value])
  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current) }, [])

  const onToggle = (path) => {
    setCollapsed((cur) => {
      const next = new Set(cur)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }
  const onCopyValue = (str) => {
    void writeClipboard(String(str)).then((ok) => {
      if (!ok) return
      setCopiedNotice(true)
      if (timerRef.current) clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => { timerRef.current = 0; setCopiedNotice(false) }, 1000)
    })
  }

  const { root, hitCap } = useMemo(
    () => buildJsonTreeModel(value, collapsed, MAX_JSON_TREE_NODES),
    [value, collapsed],
  )
  const tree = renderJsonTreeNode(root, onToggle, onCopyValue)

  return h('div', { className: 'dsb-pv-json-shell' },
    h('div', { className: 'dsb-pv-banner dsb-pv-json-bar' },
      h('span', null, copiedNotice
        ? t('Copied')
        : (hitCap ? t('Showing first {count} nodes', { count: MAX_JSON_TREE_NODES }) : t('Click a value to copy'))),
      h('div', { className: 'dsb-pv-json-actions' },
        h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm',
          onClick: () => setCollapsed(new Set()),
        }, t('Expand all')),
        h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm',
          onClick: () => setCollapsed(collectCollapsiblePaths(value, '$', 0, 1)),
        }, t('Collapse all')))),
    h('div', { className: 'dsb-pv-json-tree' }, tree))
}

export function JsonlTablePreview({ parsed }) {
  if (!parsed || parsed.headers.length === 0) return h('div', { className: 'dsb-rp-empty' }, t('Empty file'))
  return h('div', { className: 'dsb-pv-table-wrap' },
    h('table', { className: 'dsb-pv-table' },
      h('thead', null, h('tr', null,
        h('th', { className: 'dsb-pv-rn', 'aria-hidden': true }, '#'),
        parsed.headers.map((col, idx) => h('th', { key: idx }, col)))),
      h('tbody', null, parsed.rows.map((cells, rIdx) => h('tr', { key: rIdx },
        h('td', { className: 'dsb-pv-rn' }, rIdx + 1),
        parsed.headers.map((_, cIdx) => h('td', { key: cIdx }, cells[cIdx] ?? '')))))),
    parsed.truncatedRows ? h('p', { className: 'dsb-pv-note' }, t('Showing first {count} rows', { count: MAX_JSONL_ROWS })) : null)
}

// ---- BinaryInspectorPreview (Hex + ASCII dump + signature + external open) ----

export function BinaryInspectorPreview({ file, canOpenApp, onOpen, onRevealInFolder }) {
  const rows = Array.isArray(file?.hexPreview?.rows) ? file.hexPreview.rows : []
  const shownBytes = file?.hexPreview?.shownBytes ?? 0
  const [copiedHex, setCopiedHex] = useState(false)
  const copyTimer = useRef(0)

  useEffect(() => () => { if (copyTimer.current) clearTimeout(copyTimer.current) }, [])

  if (rows.length === 0) {
    return h('div', { className: 'dsb-pv-fallback' },
      h('span', { className: 'dsb-pv-fallback-ico', 'aria-hidden': true }, h(FileIcon)),
      h('strong', null, file.name),
      file.detectedType ? h('span', { className: 'dsb-pv-badge' }, file.detectedType) : null,
      h('span', { className: 'dsb-pv-note' }, t('Binary file cannot be previewed as text')),
      (canOpenApp || typeof onRevealInFolder === 'function')
        ? h('div', { className: 'dsb-pv-fallback-actions' },
          canOpenApp ? h('button', { type: 'button', className: 'bt-soft', onClick: onOpen }, h(OpenExternalIcon), t('Open in app')) : null,
          typeof onRevealInFolder === 'function' ? h('button', { type: 'button', className: 'bt-soft', onClick: onRevealInFolder }, h(FolderIcon), t('Show in folder')) : null)
        : null)
  }

  const copyHex = () => {
    const dump = rows.map(r => `${r.offset}  ${r.hex}  |${r.ascii}|`).join('\n')
    void writeClipboard(dump).then((ok) => {
      if (!ok) return
      setCopiedHex(true)
      if (copyTimer.current) clearTimeout(copyTimer.current)
      copyTimer.current = setTimeout(() => { copyTimer.current = 0; setCopiedHex(false) }, 1200)
    })
  }

  return h('div', { className: 'dsb-pv-hex-shell' },
    h('div', { className: 'dsb-pv-banner dsb-pv-hex-bar' },
      h('span', null, [
        file.detectedType || t('Binary file'),
        Number.isFinite(file.size) && shownBytes > 0
          ? t('Showing first {shown} of {total}', { shown: fileSizeText(shownBytes), total: fileSizeText(file.size) })
          : null,
      ].filter(Boolean).join(' · ')),
      h('div', { className: 'dsb-pv-hex-actions' },
        h('button', {
          type: 'button',
          className: 'bt-icon-btn dsb-pv-copy',
          'aria-label': copiedHex ? t('Copied') : t('Copy'),
          title: copiedHex ? t('Copied') : t('Copy'),
          onClick: copyHex,
        }, copiedHex ? h(CheckIcon) : h(CopyIcon)),
        canOpenApp ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: onOpen }, h(OpenExternalIcon), t('Open in app')) : null,
        typeof onRevealInFolder === 'function' ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: onRevealInFolder }, h(FolderIcon), t('Show in folder')) : null)),
    h('div', { className: 'dsb-pv-hex-wrap' },
      h('table', { className: 'dsb-pv-hex-table' },
        h('tbody', null, rows.map(row => h('tr', { key: row.offset },
          h('td', { className: 'dsb-pv-hex-off' }, row.offset),
          h('td', { className: 'dsb-pv-hex-bytes' }, row.hex),
          h('td', { className: 'dsb-pv-hex-ascii' }, row.ascii)))))))
}
