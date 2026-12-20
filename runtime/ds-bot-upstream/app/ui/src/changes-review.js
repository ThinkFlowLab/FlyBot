// Turn workspace change review tab for the right panel.
// Loads summaries and line-by-line hunks via `workspace-changes` (ctx.workspaceChanges),
// supporting Unified / Split view, syntax highlighting, line wrap, explicit status banners,
// and direct file jump via `initialFileIndex` / `initialPath`.
import { createElement as h, Fragment, useEffect, useMemo, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { hostText, t } from '../../../ds-bot/src/client/i18n.js'
import { DiffIcon, FileIcon } from '../../../ds-bot/src/client/icons.js'
import { normalizeLanguage, renderTokenList, useHighlightedLines } from './code-highlight.js'

export const MAX_RENDERED_DIFF_LINES = 5000

const SPECIAL_LANG_NAMES = {
  dockerfile: 'dockerfile',
  makefile: 'makefile',
  gnumakefile: 'makefile',
}

export function languageForDiffPath(filePath) {
  if (typeof filePath !== 'string' || filePath === '') return ''
  const base = filePath.split(/[\\/]/).filter(Boolean).at(-1) ?? ''
  const lower = base.toLowerCase()
  if (Object.hasOwn(SPECIAL_LANG_NAMES, lower)) return SPECIAL_LANG_NAMES[lower]
  const dot = lower.lastIndexOf('.')
  if (dot <= 0 || dot === lower.length - 1) return ''
  return normalizeLanguage(lower.slice(dot + 1))
}

export function parseHunkRows(hunk) {
  let oldLine = hunk.oldStart ?? 1
  let newLine = hunk.newStart ?? 1
  return (hunk.lines ?? []).map((raw) => {
    const text = String(raw ?? '')
    const prefix = text[0]
    if (prefix === '+') return { kind: 'add', old: null, new: newLine++, text: text.slice(1) }
    if (prefix === '-') return { kind: 'del', old: oldLine++, new: null, text: text.slice(1) }
    return { kind: 'ctx', old: oldLine++, new: newLine++, text: prefix === ' ' ? text.slice(1) : text }
  })
}

/**
 * Pairs a hunk's lines for side-by-side Split view: runs of deletions align row-by-row
 * with the immediately following run of additions, and context lines appear on both sides.
 */
export function splitHunkRows(hunk) {
  const rows = []
  let dels = []
  let adds = []
  const flush = () => {
    const len = Math.max(dels.length, adds.length)
    for (let i = 0; i < len; i += 1) {
      rows.push({
        left: dels[i] ?? null,
        right: adds[i] ?? null,
      })
    }
    dels = []
    adds = []
  }
  for (const row of parseHunkRows(hunk)) {
    if (row.kind === 'del') {
      dels.push({ no: row.old, text: row.text, kind: 'del', seq: row.old })
    } else if (row.kind === 'add') {
      adds.push({ no: row.new, text: row.text, kind: 'add', seq: row.new })
    } else {
      flush()
      rows.push({
        left: { no: row.old, text: row.text, kind: 'ctx', seq: row.old },
        right: { no: row.new, text: row.text, kind: 'ctx', seq: row.new },
      })
    }
  }
  flush()
  return rows
}

export function capRenderedHunks(hunks, maxLines = MAX_RENDERED_DIFF_LINES) {
  if (!Array.isArray(hunks) || hunks.length === 0) return { hunks: [], truncated: false }
  let budget = maxLines
  const kept = []
  let truncated = false
  for (const hunk of hunks) {
    const lines = Array.isArray(hunk?.lines) ? hunk.lines : []
    if (budget <= 0) {
      truncated = true
      break
    }
    if (lines.length <= budget) {
      kept.push(hunk)
      budget -= lines.length
    } else {
      kept.push({ ...hunk, lines: lines.slice(0, budget) })
      budget = 0
      truncated = true
    }
  }
  return { hunks: kept, truncated }
}

export function resolveInitialFileIndex(files, requestedIndex, requestedPath) {
  if (!Array.isArray(files) || files.length === 0) return 0
  if (Number.isInteger(requestedIndex)) {
    const byEntryIndex = files.findIndex(file => file?.index === requestedIndex)
    if (byEntryIndex !== -1) return byEntryIndex
    if (requestedIndex >= 0 && requestedIndex < files.length) return requestedIndex
  }
  if (typeof requestedPath === 'string' && requestedPath !== '') {
    const byPath = files.findIndex(file => file?.path === requestedPath || file?.display === requestedPath)
    if (byPath !== -1) return byPath
  }
  return 0
}

function buildHunkHighlightPlan(hunks) {
  const oldLines = []
  const newLines = []
  const parsed = hunks.map((hunk) => {
    const rows = parseHunkRows(hunk)
    const oldIndexByRow = new Map()
    const newIndexByRow = new Map()
    rows.forEach((row, idx) => {
      if (row.old !== null) {
        oldIndexByRow.set(idx, oldLines.length)
        oldLines.push(row.text)
      }
      if (row.new !== null) {
        newIndexByRow.set(idx, newLines.length)
        newLines.push(row.text)
      }
    })
    return { hunk, rows, oldIndexByRow, newIndexByRow }
  })
  return {
    parsed,
    oldSource: oldLines.join('\n'),
    newSource: newLines.join('\n'),
  }
}

function renderDiffText(text, tokens, keyPrefix) {
  if (Array.isArray(tokens) && tokens.length > 0) {
    return renderTokenList(tokens, keyPrefix)
  }
  return text || '\u00a0'
}

function TextDiffBody({ diff, filePath, viewMode, wrap }) {
  const { hunks, truncated: lineCapTruncated } = useMemo(
    () => capRenderedHunks(diff?.hunks),
    [diff?.hunks],
  )
  const truncated = lineCapTruncated || diff?.truncated === true
  const lang = useMemo(() => languageForDiffPath(diff?.path || filePath || ''), [diff?.path, filePath])
  const plan = useMemo(() => buildHunkHighlightPlan(hunks), [hunks])
  const oldTokens = useHighlightedLines(plan.oldSource, lang)
  const newTokens = useHighlightedLines(plan.newSource, lang)

  const banners = []
  if (diff?.before === false) {
    banners.push({ status: 'created', text: t('Created file') })
  } else if (diff?.after === false) {
    banners.push({ status: 'deleted', text: t('Deleted file') })
  } else if (hunks.length === 0) {
    banners.push({ status: 'unchanged', text: t('No line differences') })
  }
  if (diff?.coarse === true) {
    banners.push({ status: 'coarse', text: t('Large diff — showing full replacement') })
  }
  if (truncated) {
    banners.push({ status: 'truncated', text: t('Diff truncated to first {count} lines', { count: MAX_RENDERED_DIFF_LINES }) })
  }

  return h('div', {
    className: 'dsb-chg-diff',
    'data-view': viewMode,
    'data-wrap': wrap ? '' : undefined,
  },
  banners.map((banner) => h('div', {
    key: banner.status,
    className: 'dsb-chg-banner',
    'data-diff-status': banner.status,
    role: 'status',
  }, banner.text)),
  hunks.length === 0
    ? (banners.some(b => b.status === 'unchanged') ? null : h('div', { className: 'dsb-rp-empty' }, t('No line differences')))
    : plan.parsed.map(({ hunk, rows, oldIndexByRow, newIndexByRow }, hIdx) => {
      const header = `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`
      if (viewMode === 'split') {
        const oldTokByNo = new Map()
        const newTokByNo = new Map()
        rows.forEach((row, rIdx) => {
          if (row.old !== null && oldTokens) {
            const idx = oldIndexByRow.get(rIdx)
            if (idx !== undefined) oldTokByNo.set(row.old, oldTokens[idx])
          }
          if (row.new !== null && newTokens) {
            const idx = newIndexByRow.get(rIdx)
            if (idx !== undefined) newTokByNo.set(row.new, newTokens[idx])
          }
        })
        const paired = splitHunkRows(hunk)
        return h('div', { key: hIdx, className: 'dsb-chg-hunk' },
          h('div', { className: 'dsb-chg-hunk-hdr' }, header),
          h('table', { className: 'dsb-pv-code dsb-chg-table dsb-chg-split' },
            h('tbody', null, paired.map((pair, pIdx) => {
              const left = pair.left
              const right = pair.right
              const leftCls = left ? `is-${left.kind}` : 'is-empty'
              const rightCls = right ? `is-${right.kind}` : 'is-empty'
              const leftTok = left ? oldTokByNo.get(left.no) : null
              const rightTok = right ? newTokByNo.get(right.no) : null
              return h('tr', { key: pIdx, className: 'dsb-chg-split-row' },
                h('td', { className: `dsb-pv-ln dsb-chg-side ${leftCls}`, 'aria-hidden': true }, left?.no ?? ''),
                h('td', { className: `dsb-chg-sign dsb-chg-side ${leftCls}`, 'aria-hidden': true }, left?.kind === 'del' ? '−' : ' '),
                h('td', { className: `dsb-pv-line dsb-chg-side dsb-chg-split-cell ${leftCls}${leftTok ? ' hljs' : ''}` },
                  left ? renderDiffText(left.text, leftTok, `sl:${hIdx}:${pIdx}`) : '\u00a0'),
                h('td', { className: `dsb-pv-ln dsb-chg-side dsb-chg-split-mid ${rightCls}`, 'aria-hidden': true }, right?.no ?? ''),
                h('td', { className: `dsb-chg-sign dsb-chg-side ${rightCls}`, 'aria-hidden': true }, right?.kind === 'add' ? '+' : ' '),
                h('td', { className: `dsb-pv-line dsb-chg-side dsb-chg-split-cell ${rightCls}${rightTok ? ' hljs' : ''}` },
                  right ? renderDiffText(right.text, rightTok, `sr:${hIdx}:${pIdx}`) : '\u00a0'))
            }))))
      }
      return h('div', { key: hIdx, className: 'dsb-chg-hunk' },
        h('div', { className: 'dsb-chg-hunk-hdr' }, header),
        h('table', { className: 'dsb-pv-code dsb-chg-table' },
          h('tbody', null, rows.map((row, lIdx) => {
            const tok = row.kind === 'del'
              ? (oldTokens ? oldTokens[oldIndexByRow.get(lIdx)] : null)
              : (newTokens ? newTokens[newIndexByRow.get(lIdx)] : null)
            return h('tr', { key: lIdx, className: `dsb-chg-row is-${row.kind}` },
              h('td', { className: 'dsb-pv-ln', 'aria-hidden': true }, row.old ?? ''),
              h('td', { className: 'dsb-pv-ln', 'aria-hidden': true }, row.new ?? ''),
              h('td', { className: 'dsb-chg-sign', 'aria-hidden': true }, row.kind === 'add' ? '+' : row.kind === 'del' ? '−' : ' '),
              h('td', { className: tok ? 'dsb-pv-line hljs' : 'dsb-pv-line' }, renderDiffText(row.text, tok, `u:${hIdx}:${lIdx}`)))
          }))))
    }))
}

/**
 * Displays a turn's changed files and per-file Unified / Split diff hunks in the right panel.
 */
export function ChangesReview({ changes, initialFileIndex, initialPath, onOpenFile }) {
  const [summary, setSummary] = useState(null)
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [diff, setDiff] = useState(null)
  const [loadingSummary, setLoadingSummary] = useState(false)
  const [loadingDiff, setLoadingDiff] = useState(false)
  const [error, setError] = useState('')
  const [viewMode, setViewMode] = useState('unified')
  const [wrap, setWrap] = useState(false)

  const sessionId = changes?.sessionId
  const seq = changes?.seq
  const requestedIndex = Number.isInteger(changes?.initialFileIndex)
    ? changes.initialFileIndex
    : (Number.isInteger(initialFileIndex) ? initialFileIndex : undefined)
  const requestedPath = typeof changes?.initialPath === 'string' && changes.initialPath !== ''
    ? changes.initialPath
    : (typeof initialPath === 'string' && initialPath !== '' ? initialPath : undefined)
  const validTarget = typeof sessionId === 'string' && sessionId !== '' && Number.isInteger(seq)

  useEffect(() => {
    if (!validTarget) {
      setSummary(null)
      setDiff(null)
      setLoadingSummary(false)
      setLoadingDiff(false)
      setError('')
      return undefined
    }
    let alive = true
    setSummary(null)
    setDiff(null)
    setLoadingDiff(false)
    setLoadingSummary(true)
    setError('')
    void call('workspace-changes', { sessionId, seq })
      .then((res) => {
        if (!alive) return
        setSummary(res)
        setSelectedIndex(resolveInitialFileIndex(res?.files, requestedIndex, requestedPath))
        setLoadingSummary(false)
      })
      .catch((failure) => {
        if (!alive) return
        setError(hostText(failure?.message ?? String(failure)))
        setSummary(null)
        setLoadingSummary(false)
      })
    return () => { alive = false }
  }, [validTarget, sessionId, seq])

  // Honor direct file jump even when switching files within the already-loaded turn summary.
  useEffect(() => {
    if (!summary || summary.sessionId !== sessionId || summary.seq !== seq) return
    if (requestedIndex === undefined && requestedPath === undefined) return
    setSelectedIndex(resolveInitialFileIndex(summary.files, requestedIndex, requestedPath))
  }, [summary, sessionId, seq, requestedIndex, requestedPath, changes])

  useEffect(() => {
    if (!validTarget || !summary || summary.sessionId !== sessionId || summary.seq !== seq || !summary.files?.length) {
      setDiff(null)
      setLoadingDiff(false)
      return undefined
    }
    const target = summary.files[selectedIndex]
    if (!target) {
      setDiff(null)
      setLoadingDiff(false)
      return undefined
    }
    let alive = true
    setLoadingDiff(true)
    void call('workspace-changes', { sessionId, seq, index: target.index })
      .then((res) => {
        if (!alive) return
        setDiff(res ?? { kind: 'missing' })
        setLoadingDiff(false)
      })
      .catch((failure) => {
        if (!alive) return
        if (failure?.code === 'bot/stale') {
          setDiff({ kind: 'missing', message: hostText(failure?.message ?? t('This file diff is no longer available')) })
        } else {
          setDiff({ kind: 'error', message: hostText(failure?.message ?? String(failure)) })
        }
        setLoadingDiff(false)
      })
    return () => { alive = false }
  }, [validTarget, summary, selectedIndex, sessionId, seq])

  if (!changes || !validTarget) return h('div', { className: 'dsb-rp-empty' }, t('No changes selected'))
  if (error) return h('div', { className: 'dsb-rp-error', role: 'alert' }, h('p', null, error))
  if (loadingSummary || !summary) return h('div', { className: 'dsb-rp-empty' }, t('Loading…'))

  const files = summary.files ?? []
  const total = summary.total ?? files.length
  const added = summary.added ?? 0
  const deleted = summary.deleted ?? 0
  const currentFile = files[selectedIndex]

  if (files.length === 0) return h('div', { className: 'dsb-rp-empty' }, t('No line differences'))

  return h('div', { className: 'dsb-chg' },
    h('div', { className: 'dsb-chg-summary' },
      h('span', { className: 'dsb-chg-ico', 'aria-hidden': true }, h(DiffIcon)),
      h('span', { className: 'dsb-chg-count' }, t(total === 1 ? '{count} file changed' : '{count} files changed', { count: total })),
      added > 0 ? h('span', { className: 'bt-changes-add' }, `+${added}`) : null,
      deleted > 0 ? h('span', { className: 'bt-changes-del' }, `−${deleted}`) : null),
    h('div', { className: 'dsb-chg-files', role: 'listbox', 'aria-label': t('Changed files') },
      files.map((file, idx) => h('button', {
        key: `${file.index}:${file.path}`,
        type: 'button',
        role: 'option',
        className: 'dsb-chg-file',
        'aria-selected': idx === selectedIndex,
        onClick: () => setSelectedIndex(idx),
      },
      h('span', { className: 'dsb-chg-file-name', title: file.display }, file.display),
      h('span', { className: 'dsb-chg-file-stats' },
        file.binary ? h('span', { className: 'dsb-pv-badge' }, t('Binary'))
          : file.oversized ? h('span', { className: 'dsb-pv-badge' }, t('Large'))
            : [
                file.added > 0 ? h('span', { key: 'a', className: 'bt-changes-add' }, `+${file.added}`) : null,
                file.deleted > 0 ? h('span', { key: 'd', className: 'bt-changes-del' }, `−${file.deleted}`) : null,
              ])))),
    currentFile ? h('div', { className: 'dsb-chg-detail-bar' },
      h('span', { className: 'dsb-pv-path', title: currentFile.display }, currentFile.display),
      h('div', { className: 'dsb-chg-controls' },
        h('div', { className: 'dsb-pv-seg', role: 'group', 'aria-label': t('Diff view') },
          h('button', {
            type: 'button',
            className: 'dsb-pv-seg-btn',
            'data-diff-mode': 'unified',
            'aria-pressed': viewMode === 'unified',
            onClick: () => setViewMode('unified'),
          }, t('Unified')),
          h('button', {
            type: 'button',
            className: 'dsb-pv-seg-btn',
            'data-diff-mode': 'split',
            'aria-pressed': viewMode === 'split',
            onClick: () => setViewMode('split'),
          }, t('Split'))),
        h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm dsb-pv-wrap-btn',
          'data-diff-wrap': wrap ? 'true' : 'false',
          'aria-pressed': wrap,
          onClick: () => setWrap(value => !value),
        }, t('Wrap')),
        onOpenFile ? h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm',
          onClick: () => onOpenFile({ path: currentFile.path, sessionId }),
        }, h(FileIcon), t('Open file')) : null)) : null,
    h('div', { className: 'dsb-chg-body', 'data-wrap': wrap ? '' : undefined },
      loadingDiff ? h('div', { className: 'dsb-rp-empty' }, t('Loading…'))
        : diff?.kind === 'text' ? h(TextDiffBody, { diff, filePath: currentFile?.path, viewMode, wrap })
          : diff?.kind === 'binary' ? h('div', { className: 'dsb-rp-empty' }, t('Binary file cannot be previewed as text'))
            : diff?.kind === 'oversized' ? h('div', { className: 'dsb-rp-empty' }, t('File is too large for diff preview'))
              : diff?.kind === 'missing' ? h('div', { className: 'dsb-chg-banner', 'data-diff-status': 'missing', role: 'status' }, diff.message || t('This file diff is no longer available'))
                : diff?.kind === 'error' ? h('div', { className: 'dsb-rp-error', role: 'alert' }, h('p', null, diff.message))
                  : null))
}
