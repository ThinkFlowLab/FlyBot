import { call } from '../../../../ds-bot/src/client/api.js'
import { hostText, t } from '../../../../ds-bot/src/client/i18n.js'
import { ChevronRightIcon } from '../../../../ds-bot/src/client/icons.js'
import { Segmented } from '../../../../ds-bot/src/client/motion.js'
import { relativeShort } from '../../../../ds-bot/src/client/text.js'
import { SettingRow as EngineRow, SettingSection as EngineSection } from '../../../../ds-bot/src/client/ui/controls.js'
import { createElement as h, useCallback, useEffect, useRef, useState } from 'react'
import { StatusAlert } from './form.js'

let archivedCache = null

function shortFolderName(cwd) {
  if (typeof cwd !== 'string' || cwd.trim() === '') return ''
  const parts = cwd.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? ''
}

function InactiveSessionsPreview({ readOnly, onOpenSession }) {
  const [preview, setPreview] = useState(null)
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const mounted = useRef(true)

  const load = useCallback(async () => {
    const next = await call('engine-inactive-sessions')
    if (mounted.current) setPreview(next)
  }, [])

  const refresh = useCallback(() => {
    setBusy(true)
    setError('')
    void load().catch(failure => {
      if (mounted.current) setError(hostText(failure?.message ?? String(failure)))
    }).finally(() => {
      if (mounted.current) setBusy(false)
    })
  }, [load])

  useEffect(() => {
    mounted.current = true
    refresh()
    return () => { mounted.current = false }
  }, [refresh])

  const changeDays = async (days) => {
    if (readOnly || busy || days === preview?.days) return
    setBusy(true)
    setError('')
    try {
      const next = await call('engine-inactive-sessions-set', { days })
      if (!mounted.current) return
      setPreview({ ...next, sessions: next.enabled ? null : [] })
      if (next.enabled) await load()
    } catch (failure) {
      if (mounted.current) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  const label = t('Preview after')
  return h(EngineSection, { title: t('Inactive Classic sessions') },
    h(EngineRow, { label, hint: t('Nothing is archived automatically.') },
      h(Segmented, { label, value: preview?.days }, [null, 7, 30, 90].map(days => h('button', {
        key: days ?? 'off',
        type: 'button',
        disabled: readOnly || busy,
        'aria-pressed': preview?.days === days,
        onClick: () => { void changeDays(days) },
      }, days === null ? t('Off') : t('{count} days', { count: days }))))),
    busy ? h('div', { className: 'dsb-engine-empty', role: 'status' }, t('Loading…')) : null,
    error ? h('div', { className: 'bt-set-row' },
      h('div', { className: 'bt-set-copy' }, h(StatusAlert, { error })),
      preview?.sessions == null ? h('button', {
        type: 'button',
        className: 'bt-soft bt-soft-sm',
        onClick: refresh,
      }, t('Retry')) : null) : null,
    !busy && preview?.enabled && preview.sessions?.length === 0
      ? h('div', { className: 'dsb-engine-empty' }, t('No inactive Classic sessions.'))
      : null,
    !busy ? preview?.sessions?.map(entry => h('button', {
      key: entry.id,
      type: 'button',
      className: 'bt-set-row',
      onClick: () => onOpenSession(entry.id),
    },
    h('span', { className: 'bt-set-copy' },
      h('span', null, entry.title || t('New session')),
      h('span', { className: 'bt-set-hint' }, t('Inactive for {count} days', { count: entry.inactiveDays }))),
    h('span', { className: 'bt-chevron', 'aria-hidden': true }, h(ChevronRightIcon)))) : null)
}

export function ArchivedSessionsPage({ readOnly = false, close, onRestoredSession, onOpenClassicSession }) {
  const [sessions, setSessions] = useState(() => archivedCache)
  const [loading, setLoading] = useState(() => archivedCache === null)
  const [busyId, setBusyId] = useState('')
  const [error, setError] = useState('')
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const load = useCallback(async () => {
    if (archivedCache === null) setLoading(true)
    setError('')
    try {
      const next = await call('engine-archived-list')
      archivedCache = next?.sessions ?? []
      if (mounted.current) setSessions(archivedCache)
    } catch (failure) {
      if (mounted.current) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (mounted.current) setLoading(false)
    }
  }, [])

  useEffect(() => { void load() }, [load])

  const restore = async (sessionId) => {
    if (busyId || readOnly) return
    setBusyId(sessionId)
    setError('')
    try {
      await call('engine-archived-unarchive', { sessionId })
      await load()
      await onRestoredSession?.(sessionId)
    } catch (failure) {
      if (mounted.current) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (mounted.current) setBusyId('')
    }
  }

  const list = sessions ?? []
  return h('div', { className: 'dsb-engine-page', 'data-engine-section': 'archived-sessions' },
    h(InactiveSessionsPreview, { readOnly, onOpenSession: sessionId => {
      onOpenClassicSession?.(sessionId)
      close?.()
    } }),
    h(StatusAlert, { error }),
    loading && sessions === null
      ? h('div', { className: 'dsb-engine-loading', role: 'status' }, t('Loading…'))
      : list.length === 0
      ? h('div', { className: 'dsb-engine-empty' }, t('No archived sessions.'))
      : h(EngineSection, {},
        list.map(entry => h(EngineRow, {
          key: entry.id,
          label: entry.title || t('New session'),
          hint: [entry.updatedAt > 0 ? relativeShort(entry.updatedAt) : '', shortFolderName(entry.cwd)].filter(Boolean).join(' · ') || undefined,
        },
        h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm',
          disabled: Boolean(busyId) || readOnly,
          onClick: () => { void restore(entry.id) },
        }, t('Restore'))))))
}
