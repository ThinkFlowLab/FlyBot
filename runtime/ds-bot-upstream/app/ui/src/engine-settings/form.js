import { t } from '../../../../ds-bot/src/client/i18n.js'
import { SelectMenu } from '../../../../ds-bot/src/client/select-menu.js'
import { SettingRow as EngineRow, SettingSection as EngineSection, Switch } from '../../../../ds-bot/src/client/ui/controls.js'
import { createElement as h, Fragment, useEffect, useRef, useState } from 'react'
import { defaultForField, fieldInputString, hasPath, namespaceTitle, readPath, validateNumberText } from './schema.js'

export function StatusAlert({ error, notice }) {
  return h(Fragment, null,
    error ? h('div', { className: 'bt-error', role: 'alert', style: { padding: 0 } }, error) : null,
    notice ? h('div', { className: 'dsb-engine-notice', role: 'status' }, notice) : null)
}

export function ReadOnlyBanner({ readOnly = false, writable = true }) {
  if (!readOnly && writable !== false) return null
  const text = readOnly
    ? t('This window is read-only. Close the other DS Bot window to make changes here.')
    : t('Engine settings are read-only in this profile.')
  return h('div', { className: 'dsb-engine-readonly', role: 'status' }, text)
}

export function EngineFormBar({ dirty, invalid, saving, saved, disabled, canResetAll = false, onResetAll, onSave, onDiscard }) {
  return h('div', { className: 'dsb-engine-form-bar' },
    saved ? h('span', { className: 'dsb-engine-saved', role: 'status' }, t('Saved')) : null,
    canResetAll && typeof onResetAll === 'function'
      ? h('button', {
        type: 'button',
        className: 'bt-soft bt-soft-sm dsb-engine-reset-all',
        disabled: disabled || saving,
        onClick: onResetAll,
      }, t('Reset all'))
      : null,
    h('button', {
      type: 'button',
      className: 'bt-soft bt-soft-sm',
      disabled: !dirty || saving,
      onClick: onDiscard,
    }, t('Discard')),
    h('button', {
      type: 'button',
      className: 'bt-send bt-soft-sm',
      disabled: !dirty || invalid || saving || disabled,
      onClick: onSave,
    }, saving ? t('Saving…') : t('Save')))
}

export function dropNamespacesFromMap(map, nsSet) {
  if (!nsSet || nsSet.size === 0) return map
  let changed = false
  const next = {}
  for (const [compound, val] of Object.entries(map)) {
    const colon = compound.indexOf(':')
    const ns = colon >= 0 ? compound.slice(0, colon) : compound
    if (nsSet.has(ns)) {
      changed = true
    } else {
      next[compound] = val
    }
  }
  return changed ? next : map
}

export function StagedSchemaGroupForm({
  groupKey = '',
  entries,
  detailTitle,
  disabled,
  readOnly = false,
  writable = true,
  canOpenConfigFile = false,
  configFilePath = '',
  openingConfigFile = false,
  onOpenConfigFile,
  onSaveNamespaces,
  onSecretMutate,
}) {
  const [overrides, setOverrides] = useState({})
  const [resets, setResets] = useState({})
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const savedTimer = useRef(0)
  const prevGroupRef = useRef(groupKey)

  useEffect(() => {
    if (prevGroupRef.current !== groupKey) {
      prevGroupRef.current = groupKey
      setOverrides({})
      setResets({})
      setSaved(false)
    }
  }, [groupKey])
  useEffect(() => () => clearTimeout(savedTimer.current), [])

  const setFieldDraft = (ns, key, val) => {
    const compound = `${ns}:${key}`
    setSaved(false)
    setOverrides(prev => ({ ...prev, [compound]: val }))
    setResets((prev) => {
      if (!prev[compound]) return prev
      const next = { ...prev }
      delete next[compound]
      return next
    })
  }

  const stageReset = (descriptor, field) => {
    const compound = `${descriptor.ns}:${field.key}`
    setSaved(false)
    setOverrides((prev) => {
      if (!Object.prototype.hasOwnProperty.call(prev, compound)) return prev
      const next = { ...prev }
      delete next[compound]
      return next
    })
    setResets(prev => ({ ...prev, [compound]: true }))
  }

  const errorsByKey = {}
  const displayValues = {}
  const pendingByNs = []
  let invalid = false
  let dirty = false

  for (const { descriptor, fields } of entries) {
    const ops = []
    for (const field of fields) {
      if (field.kind === 'secret' || field.kind === 'config-file') continue
      const compound = `${descriptor.ns}:${field.key}`
      const curRaw = readPath(descriptor.value, field.path)
      const defVal = defaultForField(descriptor, field)
      const userSet = hasPath(descriptor.user, field.path)
      const serverDisplay = field.kind === 'boolean'
        ? (typeof curRaw === 'boolean' ? curRaw : Boolean(field.value))
        : fieldInputString(curRaw ?? field.value)
      const hasOverride = Object.prototype.hasOwnProperty.call(overrides, compound)
      const draftVal = resets[compound]
        ? (field.kind === 'boolean' ? Boolean(defVal) : fieldInputString(defVal))
        : (hasOverride ? overrides[compound] : serverDisplay)
      displayValues[compound] = draftVal

      if (resets[compound]) {
        if (userSet || curRaw !== defVal) {
          dirty = true
          ops.push({ op: 'unset', path: field.path })
        }
        continue
      }
      if (field.kind === 'number') {
        const check = validateNumberText(draftVal, { min: field.min, max: field.max, integer: field.step === 1 })
        if (!check.ok) {
          invalid = true
          errorsByKey[compound] = check.error
          dirty = true
          continue
        }
        if (check.empty) {
          if (curRaw !== undefined && curRaw !== '') {
            dirty = true
            ops.push({ op: 'unset', path: field.path })
          }
        } else if (check.value !== curRaw) {
          dirty = true
          ops.push({ op: 'set', path: field.path, value: check.value })
        }
      } else if (field.kind === 'boolean') {
        const effective = typeof curRaw === 'boolean' ? curRaw : Boolean(field.value)
        if (Boolean(draftVal) !== effective) {
          dirty = true
          ops.push({ op: 'set', path: field.path, value: Boolean(draftVal) })
        }
      } else if (field.kind === 'select') {
        const effective = fieldInputString(curRaw ?? field.value)
        if (String(draftVal ?? '') !== effective) {
          const chosen = field.options.find(opt => String(opt.value) === String(draftVal ?? ''))
          dirty = true
          ops.push({ op: 'set', path: field.path, value: chosen ? chosen.value : draftVal })
        }
      } else {
        const effective = fieldInputString(curRaw ?? field.value)
        const nextStr = String(draftVal ?? '')
        if (nextStr !== effective) {
          dirty = true
          ops.push(nextStr === '' ? { op: 'unset', path: field.path } : { op: 'set', path: field.path, value: nextStr })
        }
      }
    }
    if (ops.length > 0) pendingByNs.push({ descriptor, ops })
  }

  const handleDiscard = () => {
    setOverrides({})
    setResets({})
    setSaved(false)
  }

  const handleSave = async () => {
    if (!dirty || invalid || saving || disabled || pendingByNs.length === 0) return
    setSaving(true)
    setSaved(false)
    try {
      const res = await onSaveNamespaces(pendingByNs)
      const ok = res === true || res?.ok === true
      const savedList = Array.isArray(res?.saved) ? res.saved : (ok ? pendingByNs.map(item => item.descriptor.ns) : [])
      if (ok) {
        setOverrides({})
        setResets({})
        setSaved(true)
        clearTimeout(savedTimer.current)
        savedTimer.current = setTimeout(() => setSaved(false), 2200)
      } else if (savedList.length > 0) {
        const savedNs = new Set(savedList)
        setOverrides(prev => dropNamespacesFromMap(prev, savedNs))
        setResets(prev => dropNamespacesFromMap(prev, savedNs))
      }
    } finally {
      setSaving(false)
    }
  }

  const hasStagedFields = entries.some(({ fields }) => fields.some(field => field.kind !== 'secret' && field.kind !== 'config-file'))
  const resettableKeys = []
  for (const { descriptor, fields } of entries) {
    for (const field of fields) {
      if (field.kind === 'secret' || field.kind === 'config-file') continue
      const compound = `${descriptor.ns}:${field.key}`
      const defVal = defaultForField(descriptor, field)
      const curVal = displayValues[compound]
      const isOverridden = hasPath(descriptor.user, field.path)
      const differsFromDefault = field.kind === 'boolean'
        ? Boolean(curVal) !== Boolean(defVal)
        : String(curVal ?? '') !== fieldInputString(defVal)
      if (!resets[compound] && (isOverridden || differsFromDefault)) {
        resettableKeys.push(compound)
      }
    }
  }
  const handleResetAll = () => {
    if (resettableKeys.length === 0) return
    setSaved(false)
    setOverrides(prev => dropKeysFromMap(prev, new Set(resettableKeys)))
    setResets((prev) => {
      const next = { ...prev }
      for (const key of resettableKeys) next[key] = true
      return next
    })
  }

  return h(Fragment, null,
    h(ReadOnlyBanner, { readOnly, writable }),
    entries.map(({ descriptor, fields }) => {
      const nsTitle = entries.length > 1 ? namespaceTitle(descriptor.ns) : undefined
      return h(EngineSection, {
        key: descriptor.ns,
        title: nsTitle && nsTitle !== detailTitle ? nsTitle : undefined,
      },
      fields.map((field) => {
        const compound = `${descriptor.ns}:${field.key}`
        if (field.kind === 'secret') {
          return h('div', { key: field.key, className: 'dsb-engine-field-wrap' },
            h(EngineRow, { label: field.label },
              h(SchemaSecretField, { field, disabled: disabled || saving, onSave: op => onSecretMutate(descriptor, op) })))
        }
        if (field.kind === 'config-file') {
          return h('div', { key: field.key, className: 'dsb-engine-field-wrap', 'data-schema-kind': field.schemaType },
            h(EngineRow, { label: field.label },
              h('button', {
                type: 'button',
                className: 'bt-soft bt-soft-sm',
                disabled: disabled || !canOpenConfigFile || openingConfigFile || saving,
                title: configFilePath || undefined,
                onClick: () => { onOpenConfigFile?.() },
              }, t('Edit in config file'))))
        }
        const err = errorsByKey[compound]
        const defVal = defaultForField(descriptor, field)
        const curVal = displayValues[compound]
        const isOverridden = hasPath(descriptor.user, field.path)
        const differsFromDefault = field.kind === 'boolean'
          ? Boolean(curVal) !== Boolean(defVal)
          : String(curVal ?? '') !== fieldInputString(defVal)
        const showReset = !resets[compound] && (isOverridden || differsFromDefault)
        const resetBtn = showReset
          ? h('button', {
            type: 'button',
            className: 'bt-mini',
            disabled: disabled || saving,
            onClick: () => stageReset(descriptor, field),
          }, t('Reset'))
          : null

        let control
        if (field.kind === 'boolean') {
          control = h(Switch, {
            label: field.label,
            on: Boolean(curVal),
            disabled: disabled || saving,
            onChange: next => setFieldDraft(descriptor.ns, field.key, next),
          })
        } else if (field.kind === 'select') {
          control = h(SelectMenu, {
            'aria-label': field.label,
            value: String(curVal ?? ''),
            disabled: disabled || saving,
            options: field.options.map(opt => ({ value: String(opt.value), label: opt.label })),
            onChange: next => setFieldDraft(descriptor.ns, field.key, next),
          })
        } else if (field.kind === 'number') {
          control = h('input', {
            className: 'bt-input bt-set-number',
            type: 'number',
            min: field.min,
            max: field.max,
            step: field.step,
            disabled: disabled || saving,
            'aria-label': field.label,
            'aria-invalid': err ? true : undefined,
            value: String(curVal ?? ''),
            onChange: event => setFieldDraft(descriptor.ns, field.key, event.target.value),
          })
        } else {
          control = h('input', {
            className: 'bt-input dsb-engine-text',
            type: 'text',
            disabled: disabled || saving,
            'aria-label': field.label,
            value: String(curVal ?? ''),
            onChange: event => setFieldDraft(descriptor.ns, field.key, event.target.value),
          })
        }

        return h('div', { key: field.key, className: 'dsb-engine-field-wrap' },
          h(EngineRow, { label: field.label },
            h('div', { className: 'dsb-engine-inline' }, resetBtn, control)),
          err ? h('div', { className: 'dsb-engine-field-err', role: 'alert' }, err) : null)
      }))
    }),
    hasStagedFields ? h(EngineFormBar, {
      dirty,
      invalid,
      saving,
      saved,
      disabled,
      canResetAll: resettableKeys.length > 0,
      onResetAll: handleResetAll,
      onSave: () => { void handleSave() },
      onDiscard: handleDiscard,
    }) : null)
}

export function dropKeysFromMap(map, keys) {
  if (!keys || keys.size === 0) return map
  let changed = false
  const next = {}
  for (const [key, val] of Object.entries(map)) {
    if (keys.has(key)) { changed = true; continue }
    next[key] = val
  }
  return changed ? next : map
}

export function SchemaSecretField({ field, disabled, onSave }) {
  const [text, setText] = useState('')
  const save = () => {
    const trimmed = text.trim()
    if (trimmed === '') return
    onSave({ op: 'set', path: field.path, value: trimmed })
    setText('')
  }
  return h('div', { className: 'dsb-engine-inline' },
    h('input', {
      className: 'bt-input dsb-engine-secret',
      type: 'password',
      autoComplete: 'off',
      disabled,
      placeholder: field.isSet ? t('Configured') : t('Not set'),
      'aria-label': field.label,
      value: text,
      onChange: event => setText(event.target.value),
      onKeyDown: event => { if (event.key === 'Enter') save() },
    }),
    text.trim() !== '' ? h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled, onClick: save }, t('Save')) : null,
    field.isSet ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled, onClick: () => onSave({ op: 'unset', path: field.path }) }, t('Clear')) : null)
}
