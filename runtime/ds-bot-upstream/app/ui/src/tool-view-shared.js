// Shared UI shell and pure helpers for built-in tool call cards.
// Kept in a leaf module so specialized tool view modules never form circular imports.
import { createElement as h, useState } from 'react'
import { writeClipboard } from '../../../ds-bot/src/client/dsh-primitives.js'
import { CheckIcon, CopyIcon } from '../../../ds-bot/src/client/icons.js'
import { t } from '../../../ds-bot/src/client/i18n.js'

export function compact(value, max = 96) {
  const flat = String(value ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

export function readArgText(block, ...keys) {
  for (const key of keys) {
    const value = block?.args?.text?.(key)
    if (typeof value === 'string' && value !== '') return value
  }
  return ''
}

export function readArgValue(block, key) {
  const fromPartial = block?.args?.value?.(key)
  if (fromPartial !== undefined) return fromPartial
  const raw = block?.call?.argsRaw ?? block?.argsRaw
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed[key] : undefined
  } catch {
    return undefined
  }
}

export function shortPath(raw, cwd) {
  if (typeof raw !== 'string' || raw === '') return ''
  if (typeof cwd === 'string' && cwd !== '') {
    const normRaw = raw.replaceAll('\\', '/')
    const normCwd = cwd.replaceAll('\\', '/').replace(/\/+$/, '')
    if (normRaw === normCwd) return '.'
    if (normRaw.startsWith(`${normCwd}/`)) return normRaw.slice(normCwd.length + 1)
  }
  return raw
}

// Exact mirror of `@deepseek-ai/dsh-shell/render` `parseExitStatus`, extended to handle
// negative Windows NTSTATUS exit codes and `null` exit codes without falling back to 0.
export function parseExitStatus(text) {
  const source = typeof text === 'string' ? text : ''
  const signal = /\n\[killed by signal: ([^\]\n]+)\]$/.exec(source)
  if (signal?.[1] !== undefined) {
    return { body: source.slice(0, signal.index), signal: signal[1] }
  }
  const exit = /\n\[exit code: (-?\d+|null)\]$/.exec(source)
  if (exit?.[1] !== undefined) {
    const raw = exit[1]
    return {
      body: source.slice(0, exit.index),
      exitCode: raw === 'null' ? null : Number(raw),
    }
  }
  return { body: source, exitCode: 0 }
}

// Recognizes DSH `@deepseek-ai/dsh-spill-policy` notices appended when large tool output
// was spilled to disk (in which case any trailing `[exit code: N]` marker may have been clipped).
export function hasSpillNotice(text) {
  if (typeof text !== 'string' || text === '') return false
  return text.includes('Full formatted result stored at:')
    || /\n\[output spilled[^\]]*\]\s*$/i.test(text)
}

export function DetailsRows({ rows }) {
  const list = Array.isArray(rows)
    ? rows.filter(row => row && row.label && row.value !== undefined && row.value !== null && row.value !== '')
    : []
  if (list.length === 0) return null
  return h('dl', { className: 'dsb-tool-details' },
    list.map((row, index) => h('div', { key: `${row.label}:${index}`, className: 'dsb-tool-detail-row' },
      h('dt', { className: 'dsb-tool-detail-key' }, row.label),
      h('dd', { className: row.mono ? 'dsb-tool-detail-val is-mono' : 'dsb-tool-detail-val', title: typeof row.title === 'string' ? row.title : undefined },
        typeof row.onClick === 'function'
          ? h('button', { type: 'button', className: 'dsb-code-path dsb-code-path-btn', title: row.title, onClick: row.onClick }, row.value)
          : row.value))))
}

export function safeWebHref(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return null
  try {
    const parsed = new URL(raw.trim())
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    const host = parsed.hostname.replace(/^www\./i, '')
    const path = parsed.pathname === '/' ? '' : parsed.pathname
    return { href: parsed.toString(), host, display: `${host}${path}` }
  } catch {
    return null
  }
}

export function errorLineOf(block, isError) {
  if (!isError) return ''
  return [block?.error?.code, block?.error?.reason].filter(Boolean).join(' · ')
}

export function MiniCopy({ text, getText }) {
  const [copied, setCopied] = useState(false)
  const copy = () => {
    const value = typeof getText === 'function' ? getText() : text
    if (typeof value !== 'string' || value === '') return
    void writeClipboard(value).then((ok) => {
      if (!ok) return
      setCopied(true)
      setTimeout(() => setCopied(false), 1000)
    })
  }
  return h('button', {
    type: 'button',
    className: 'bt-mini dsb-tool-copy',
    'aria-label': copied ? t('Copied') : t('Copy'),
    title: copied ? t('Copied') : t('Copy'),
    onClick: copy,
  }, copied ? h(CheckIcon) : h(CopyIcon))
}

import { DeepViewRow } from '../../../ds-bot/src/client/ui/deep-view.js'
export { DeepViewRow as ToolCardShell }
