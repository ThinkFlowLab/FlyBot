import { call } from '../../../../ds-bot/src/client/api.js'
import { hostText, t } from '../../../../ds-bot/src/client/i18n.js'
import { SettingRow as EngineRow, SettingSection as EngineSection, Switch } from '../../../../ds-bot/src/client/ui/controls.js'
import { createElement as h, Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { EngineFormBar, ReadOnlyBanner, dropNamespacesFromMap } from './form.js'
import { fieldInputString, hasPath, readPath, validateNumberText } from './schema.js'

const routeKeyOf = route => `${route.provider}\0${route.model}`

function normalizeStoredRoutes(raw) {
  if (!Array.isArray(raw)) return []
  const seen = new Set()
  const out = []
  for (const item of raw) {
    if (!item || typeof item.provider !== 'string' || typeof item.model !== 'string') continue
    if (!item.provider || !item.model) continue
    const key = routeKeyOf(item)
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ provider: item.provider, model: item.model })
  }
  return out
}

function sameRouteLists(a, b) {
  if (a.length !== b.length) return false
  const setA = new Set(a.map(routeKeyOf))
  for (const item of b) if (!setA.has(routeKeyOf(item))) return false
  return true
}

export function SubagentDetailForm({ entries, disabled, readOnly = false, writable = true, onSaveNamespaces }) {
  const byNs = useMemo(() => new Map(entries.map(e => [e.descriptor.ns, e])), [entries])
  const limitsEntry = byNs.get('subagent')
  const modelEntry = byNs.get('subagent-model-selection-settings')

  const storedMaxDepth = limitsEntry?.descriptor?.value?.maxDepth
  const baseMaxDepth = readPath(limitsEntry?.descriptor?.base, ['maxDepth']) ?? 2
  const storedMaxActive = limitsEntry?.descriptor?.value?.maxActiveSubagents
  const baseMaxActive = readPath(limitsEntry?.descriptor?.base, ['maxActiveSubagents']) ?? 8
  const storedEnabled = modelEntry?.descriptor?.value?.enabled === true
  const storedRoutes = useMemo(
    () => normalizeStoredRoutes(modelEntry?.descriptor?.value?.allowedModels),
    [modelEntry],
  )
  const storedRouteKeys = useMemo(() => new Set(storedRoutes.map(routeKeyOf)), [storedRoutes])

  const [overrides, setOverrides] = useState({})
  const [resetFlags, setResetFlags] = useState({})
  const [draftRevisions, setDraftRevisions] = useState({})
  const [retainedUnavailable, setRetainedUnavailable] = useState(() => new Map())
  const [conflicted, setConflicted] = useState(false)
  const [catalog, setCatalog] = useState({ status: 'idle', partial: false, groups: [], error: '' })
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const savedTimer = useRef(0)

  useEffect(() => () => clearTimeout(savedTimer.current), [])

  const captureRevision = (ns) => {
    const rev = byNs.get(ns)?.descriptor?.revision
    if (rev === undefined) return
    setDraftRevisions(prev => (ns in prev ? prev : { ...prev, [ns]: rev }))
  }

  const hasOv = key => Object.prototype.hasOwnProperty.call(overrides, key)
  const setField = (key, value) => {
    setSaved(false)
    captureRevision(key.split(':')[0])
    setOverrides(prev => ({ ...prev, [key]: value }))
    setResetFlags((prev) => {
      if (!prev[key]) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
  }
  const stageFieldReset = (key) => {
    setSaved(false)
    captureRevision(key.split(':')[0])
    setOverrides((prev) => {
      if (!Object.prototype.hasOwnProperty.call(prev, key)) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
    setResetFlags(prev => ({ ...prev, [key]: true }))
  }

  const maxDepthText = resetFlags['subagent:maxDepth']
    ? String(baseMaxDepth)
    : hasOv('subagent:maxDepth') ? overrides['subagent:maxDepth'] : fieldInputString(storedMaxDepth ?? baseMaxDepth)
  const maxActiveText = resetFlags['subagent:maxActive']
    ? String(baseMaxActive)
    : hasOv('subagent:maxActive') ? overrides['subagent:maxActive'] : fieldInputString(storedMaxActive ?? baseMaxActive)
  const selectionEnabled = hasOv('subagent-model-selection-settings:enabled')
    ? overrides['subagent-model-selection-settings:enabled']
    : storedEnabled
  const selectedKeys = hasOv('subagent-model-selection-settings:selectedKeys')
    ? overrides['subagent-model-selection-settings:selectedKeys']
    : storedRouteKeys

  const resetDraft = useCallback(() => {
    setOverrides({})
    setResetFlags({})
    setDraftRevisions({})
    setRetainedUnavailable(new Map())
    setConflicted(false)
  }, [])

  const loadCatalog = useCallback(async () => {
    setCatalog(prev => ({ ...prev, status: 'loading', error: '' }))
    try {
      const res = await call('engine-model-catalog')
      setCatalog({
        status: 'ready',
        partial: res?.partial === true,
        groups: Array.isArray(res?.groups) ? res.groups : [],
        error: '',
      })
    } catch (failure) {
      setCatalog(prev => ({
        ...prev,
        status: 'error',
        error: hostText(failure?.message ?? String(failure)),
      }))
    }
  }, [])

  useEffect(() => {
    if (modelEntry && selectionEnabled && catalog.status === 'idle') {
      void loadCatalog()
    }
  }, [modelEntry, selectionEnabled, catalog.status, loadCatalog])

  const depthCheck = limitsEntry ? validateNumberText(maxDepthText, { min: 0, integer: true }) : { ok: true, empty: true }
  const activeCheck = limitsEntry ? validateNumberText(maxActiveText, { min: 1, integer: true }) : { ok: true, empty: true }

  const { groupsWithRows, routeByKey } = useMemo(() => {
    const map = new Map()
    const unavailableMap = new Map()
    for (const route of storedRoutes) unavailableMap.set(routeKeyOf(route), route)
    for (const [key, route] of retainedUnavailable) {
      if (!unavailableMap.has(key)) unavailableMap.set(key, route)
    }
    const grouped = []
    for (const group of catalog.groups) {
      const providerName = group.name || group.id
      const rows = []
      for (const model of group.models ?? []) {
        const route = { provider: group.id, model: model.id }
        const key = routeKeyOf(route)
        map.set(key, route)
        unavailableMap.delete(key)
        rows.push({
          key,
          ref: `${group.id}/${model.id}`,
          label: model.name || model.id,
          routeLabel: `${providerName} · ${group.id}/${model.id}`,
          available: true,
        })
      }
      if (rows.length > 0) grouped.push({ id: group.id, title: providerName, rows, unavailable: false })
    }
    if (unavailableMap.size > 0) {
      const unavailable = []
      for (const [key, route] of unavailableMap) {
        map.set(key, route)
        unavailable.push({
          key,
          ref: `${route.provider}/${route.model}`,
          label: `${route.provider}/${route.model}`,
          routeLabel: `${route.provider}/${route.model}`,
          available: false,
        })
      }
      grouped.push({ id: '__unavailable__', title: t('Saved but currently unavailable'), rows: unavailable, unavailable: true })
    }
    return { groupsWithRows: grouped, routeByKey: map }
  }, [catalog.groups, storedRoutes, retainedUnavailable])

  const nextRoutes = useMemo(() => {
    const out = []
    for (const key of selectedKeys) {
      const route = routeByKey.get(key)
      if (route) out.push(route)
    }
    return out
  }, [selectedKeys, routeByKey])

  const missingSelection = Boolean(modelEntry && selectionEnabled && nextRoutes.length === 0)
  const invalid = !depthCheck.ok || !activeCheck.ok || missingSelection

  const pendingByNs = []
  if (limitsEntry) {
    const ops = []
    if (resetFlags['subagent:maxDepth']) {
      if (hasPath(limitsEntry.descriptor.user, ['maxDepth']) || storedMaxDepth !== baseMaxDepth) {
        ops.push({ op: 'unset', path: ['maxDepth'] })
      }
    } else if (depthCheck.ok) {
      if (depthCheck.empty && storedMaxDepth !== undefined) ops.push({ op: 'unset', path: ['maxDepth'] })
      else if (!depthCheck.empty && depthCheck.value !== storedMaxDepth) ops.push({ op: 'set', path: ['maxDepth'], value: depthCheck.value })
    }
    if (resetFlags['subagent:maxActive']) {
      if (hasPath(limitsEntry.descriptor.user, ['maxActiveSubagents']) || storedMaxActive !== baseMaxActive) {
        ops.push({ op: 'unset', path: ['maxActiveSubagents'] })
      }
    } else if (activeCheck.ok) {
      if (activeCheck.empty && storedMaxActive !== undefined) ops.push({ op: 'unset', path: ['maxActiveSubagents'] })
      else if (!activeCheck.empty && activeCheck.value !== storedMaxActive) ops.push({ op: 'set', path: ['maxActiveSubagents'], value: activeCheck.value })
    }
    if (ops.length > 0) {
      pendingByNs.push({
        descriptor: limitsEntry.descriptor,
        expectedRevision: draftRevisions.subagent ?? limitsEntry.descriptor.revision,
        ops,
      })
    }
  }

  if (modelEntry) {
    const ops = []
    if (selectionEnabled !== storedEnabled) ops.push({ op: 'set', path: ['enabled'], value: selectionEnabled })
    if (!sameRouteLists(nextRoutes, storedRoutes)) ops.push({ op: 'set', path: ['allowedModels'], value: nextRoutes })
    if (ops.length > 0) {
      pendingByNs.push({
        descriptor: modelEntry.descriptor,
        expectedRevision: draftRevisions['subagent-model-selection-settings'] ?? modelEntry.descriptor.revision,
        ops,
      })
    }
  }

  const limitsRev = limitsEntry?.descriptor?.revision
  const modelRev = modelEntry?.descriptor?.revision
  const pendingCount = pendingByNs.length
  useEffect(() => {
    if (saving) return
    const drifted = Object.entries(draftRevisions).some(([ns, rev]) => {
      const current = byNs.get(ns)?.descriptor?.revision
      return current !== undefined && current !== rev
    })
    if (!drifted) return
    if (pendingCount === 0 && !invalid) {
      resetDraft()
    } else {
      setConflicted(true)
    }
  }, [limitsRev, modelRev, draftRevisions, saving, pendingCount, invalid, byNs, resetDraft])

  const dirty = pendingByNs.length > 0 || invalid || conflicted

  const handleSave = async () => {
    if (!dirty || invalid || conflicted || saving || disabled || pendingByNs.length === 0) return
    setSaving(true)
    setSaved(false)
    try {
      const res = await onSaveNamespaces(pendingByNs)
      const ok = res === true || res?.ok === true
      const savedList = Array.isArray(res?.saved) ? res.saved : (ok ? pendingByNs.map(item => item.descriptor.ns) : [])
      if (ok) {
        resetDraft()
        setSaved(true)
        clearTimeout(savedTimer.current)
        savedTimer.current = setTimeout(() => setSaved(false), 2200)
      } else {
        if (savedList.length > 0) {
          const savedNs = new Set(savedList)
          setOverrides(prev => dropNamespacesFromMap(prev, savedNs))
          setResetFlags(prev => dropNamespacesFromMap(prev, savedNs))
          setDraftRevisions((prev) => {
            const next = { ...prev }
            for (const ns of savedNs) delete next[ns]
            return next
          })
        }
        if (res?.stale === true) setConflicted(true)
      }
    } finally {
      setSaving(false)
    }
  }

  const retainUnavailableIfNeeded = (key) => {
    const route = routeByKey.get(key)
    if (!route) return
    const isLive = catalog.groups.some(group => (group.models ?? []).some(m => routeKeyOf({ provider: group.id, model: m.id }) === key))
    if (isLive) return
    setRetainedUnavailable((prev) => {
      if (prev.has(key)) return prev
      const next = new Map(prev)
      next.set(key, route)
      return next
    })
  }

  const toggleRoute = (key) => {
    setSaved(false)
    captureRevision('subagent-model-selection-settings')
    retainUnavailableIfNeeded(key)
    setOverrides((prev) => {
      const current = Object.prototype.hasOwnProperty.call(prev, 'subagent-model-selection-settings:selectedKeys')
        ? prev['subagent-model-selection-settings:selectedKeys']
        : storedRouteKeys
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return { ...prev, 'subagent-model-selection-settings:selectedKeys': next }
    })
  }

  const toggleGroup = (group) => {
    if (disabled || saving || !group || group.rows.length === 0) return
    setSaved(false)
    captureRevision('subagent-model-selection-settings')
    const allSelected = group.rows.every(row => selectedKeys.has(row.key))
    setOverrides((prev) => {
      const current = Object.prototype.hasOwnProperty.call(prev, 'subagent-model-selection-settings:selectedKeys')
        ? prev['subagent-model-selection-settings:selectedKeys']
        : storedRouteKeys
      const next = new Set(current)
      for (const row of group.rows) {
        if (allSelected) {
          next.delete(row.key)
        } else {
          next.add(row.key)
        }
      }
      return { ...prev, 'subagent-model-selection-settings:selectedKeys': next }
    })
  }

  return h(Fragment, null,
    h(ReadOnlyBanner, { readOnly, writable }),
    limitsEntry ? h(EngineSection, { title: t('Limits') },
      h('div', { className: 'dsb-engine-field-wrap' },
        h(EngineRow, { label: t('Max depth') },
          h('div', { className: 'dsb-engine-inline' },
            (!resetFlags['subagent:maxDepth'] && (hasPath(limitsEntry.descriptor.user, ['maxDepth']) || maxDepthText !== String(baseMaxDepth)))
              ? h('button', {
                type: 'button',
                className: 'bt-mini',
                disabled: disabled || saving,
                onClick: () => stageFieldReset('subagent:maxDepth'),
              }, t('Reset'))
              : null,
            h('input', {
              className: 'bt-input bt-set-number',
              type: 'number',
              min: 0,
              step: 1,
              disabled: disabled || saving,
              'aria-label': t('Max depth'),
              'aria-invalid': !depthCheck.ok ? true : undefined,
              value: maxDepthText,
              onChange: event => setField('subagent:maxDepth', event.target.value),
            }))),
        !depthCheck.ok ? h('div', { className: 'dsb-engine-field-err', role: 'alert' }, depthCheck.error) : null),
      h('div', { className: 'dsb-engine-field-wrap' },
        h(EngineRow, { label: t('Max active subagents') },
          h('div', { className: 'dsb-engine-inline' },
            (!resetFlags['subagent:maxActive'] && (hasPath(limitsEntry.descriptor.user, ['maxActiveSubagents']) || maxActiveText !== String(baseMaxActive)))
              ? h('button', {
                type: 'button',
                className: 'bt-mini',
                disabled: disabled || saving,
                onClick: () => stageFieldReset('subagent:maxActive'),
              }, t('Reset'))
              : null,
            h('input', {
              className: 'bt-input bt-set-number',
              type: 'number',
              min: 1,
              step: 1,
              disabled: disabled || saving,
              'aria-label': t('Max active subagents'),
              'aria-invalid': !activeCheck.ok ? true : undefined,
              value: maxActiveText,
              onChange: event => setField('subagent:maxActive', event.target.value),
            }))),
        !activeCheck.ok ? h('div', { className: 'dsb-engine-field-err', role: 'alert' }, activeCheck.error) : null)) : null,
    modelEntry ? h(EngineSection, { title: t('Subagent models') },
      h('div', { className: 'dsb-engine-field-wrap' },
        h(EngineRow, { label: t('Allow agents to choose models for subagents') },
          h(Switch, {
            label: t('Allow agents to choose models for subagents'),
            on: selectionEnabled,
            disabled: disabled || saving,
            onChange: next => setField('subagent-model-selection-settings:enabled', next),
          }))),
      selectionEnabled ? h('div', { className: 'dsb-subagent-models' },
        catalog.status === 'loading'
          ? h('div', { className: 'dsb-engine-loading', role: 'status' }, t('Loading…'))
          : catalog.status === 'error'
            ? h('div', { className: 'dsb-slot-error', role: 'alert' },
              h('span', null, catalog.error || t('Could not load models.')),
              h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => { void loadCatalog() } }, t('Retry')))
            : groupsWithRows.length === 0
              ? h('div', { className: 'dsb-engine-empty' }, t('No models available.'))
              : h(Fragment, null,
                catalog.partial ? h('div', { className: 'dsb-engine-notice', role: 'status' }, t('Some model providers could not be loaded.')) : null,
                groupsWithRows.map((group) => {
                  const allSelected = group.rows.every(row => selectedKeys.has(row.key))
                  return h('div', { key: group.id, className: 'dsb-subagent-group' },
                    h('div', { className: 'dsb-subagent-group-head' },
                      h('div', { className: 'dsb-subagent-group-title' }, group.title),
                      !group.unavailable
                        ? h('button', {
                            type: 'button',
                            className: 'bt-mini',
                            'data-subagent-provider-toggle': group.id,
                            disabled: disabled || saving,
                            onClick: () => toggleGroup(group),
                          }, allSelected ? t('Clear') : t('Select all'))
                        : null),
                    h('div', { className: 'dsb-subagent-list' },
                      group.rows.map(row => h('label', {
                        key: row.key,
                        className: 'dsb-subagent-opt',
                        'data-disabled': (disabled || saving) ? '' : undefined,
                      },
                      h('input', {
                        type: 'checkbox',
                        'data-route-key': row.ref,
                        checked: selectedKeys.has(row.key),
                        disabled: disabled || saving,
                        onChange: () => toggleRoute(row.key),
                      }),
                      h('span', { className: 'dsb-subagent-opt-copy' },
                        h('span', { className: 'dsb-subagent-opt-name' }, row.label),
                        row.available ? h('span', { className: 'dsb-subagent-opt-route' }, row.routeLabel) : null),
                      !row.available ? h('span', { className: 'dsb-subagent-opt-tag' }, t('Currently unavailable')) : null))))
                })),
        missingSelection ? h('div', { className: 'dsb-engine-field-err', 'data-inline': '', role: 'alert' }, t('Select at least one model before saving.')) : null) : null) : null,
    conflicted ? h('div', { className: 'dsb-subagent-conflict', role: 'alert' },
      t('Settings changed elsewhere. Discard your changes and try again.')) : null,
    h(EngineFormBar, {
      dirty,
      invalid: invalid || conflicted,
      saving,
      saved,
      disabled,
      onSave: () => { void handleSave() },
      onDiscard: () => { resetDraft(); setSaved(false) },
    }))
}
