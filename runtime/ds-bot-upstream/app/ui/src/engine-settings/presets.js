import { call } from '../../../../ds-bot/src/client/api.js'
import { hostText, t } from '../../../../ds-bot/src/client/i18n.js'
import { CheckIcon, CloseIcon, CodeIcon, CopyIcon, PlusIcon } from '../../../../ds-bot/src/client/icons.js'
import { ESCAPE_PRIORITY, useEscape } from '../../../../ds-bot/src/client/overlay-hooks.js'
import { presetDanger, presetName } from '../../../../ds-bot/src/client/permission-picker.js'
import { SelectMenu } from '../../../../ds-bot/src/client/select-menu.js'
import { SettingRow as EngineRow } from '../../../../ds-bot/src/client/ui/controls.js'
import { Dialog } from '../../../../ds-bot/src/client/ui/dialog.js'
import { writeClipboard } from '../primitives.js'
import { createElement as h, Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { StatusAlert } from './form.js'
import { isBuiltInPreset, presetDisplayCopy } from './inventory.js'
import { extractSchemaFields, readPath } from './schema.js'
import { useEngineSettingsState } from './state.js'

let presetsCache = null

function PresetConfigModal({ doc, onClose }) {
  const [copied, setCopied] = useState(false)
  const copyTimer = useRef(0)
  const closeBtnRef = useRef(null)
  useEffect(() => () => clearTimeout(copyTimer.current), [])

  const copyYaml = async () => {
    if (await writeClipboard(doc.content)) {
      setCopied(true)
      clearTimeout(copyTimer.current)
      copyTimer.current = setTimeout(() => setCopied(false), 1200)
    }
  }

  return h(Dialog, {
    open: true,
    size: 'lg',
    portal: true,
    focusTrap: true,
    initialFocusRef: closeBtnRef,
    variant: 'modal', layer: 'ALERT', scrim: 'dark',
    className: 'dsb-preset-modal',
    label: `${t('View configuration')} · ${doc.title}`,
    escapePriority: ESCAPE_PRIORITY.MODAL_CHILD,
    onClose,
    header: h('div', { className: 'dsb-preset-modal-head' },
      h('div', { className: 'dsb-preset-modal-titles' },
        h('h3', null, doc.title),
        h('code', { className: 'dsb-preset-id' }, doc.id)),
      h('div', { className: 'dsb-preset-modal-acts' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon', onClick: () => { void copyYaml() } },
          copied ? h(CheckIcon) : h(CopyIcon),
          copied ? t('Copied') : t('Copy')),
        h('button', { ref: closeBtnRef, type: 'button', className: 'bt-icon-btn', 'aria-label': t('Close'), onClick: onClose }, h(CloseIcon)))),
  },
  h('pre', { className: 'dsb-preset-code' }, doc.content || t('No configuration content.')))
}

export function AgentPresetsSettingsPage({ readOnly = false, close, onStartPresetCreator }) {
  const [data, setData] = useState(() => presetsCache)
  const [loading, setLoading] = useState(() => !presetsCache)
  const [readingId, setReadingId] = useState('')
  const [creating, setCreating] = useState(false)
  const [viewed, setViewed] = useState(null)
  const [error, setError] = useState('')
  const mounted = useRef(true)
  const selectSeq = useRef(0)
  const inFlightSelects = useRef(0)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const load = useCallback(async ({ clearError = true } = {}) => {
    if (!presetsCache) setLoading(true)
    if (clearError) setError('')
    try {
      const next = await call('engine-presets-list')
      presetsCache = next
      if (mounted.current) setData(next)
    } catch (failure) {
      if (mounted.current) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (mounted.current) setLoading(false)
    }
  }, [])

  useEffect(() => { void load() }, [load])

  const selectDefault = async (presetId) => {
    if (readOnly || !data?.writable) return
    const target = (data.presets ?? []).find(entry => entry.id === presetId)
    if (!target || target.isDefault || target.broken) return
    const seq = ++selectSeq.current
    const prevData = data
    const expectedRevision = inFlightSelects.current === 0 ? data.revision : undefined
    inFlightSelects.current += 1
    setError('')
    const optimistic = {
      ...data,
      presets: (data.presets ?? []).map(entry => ({ ...entry, isDefault: entry.id === presetId })),
    }
    presetsCache = optimistic
    setData(optimistic)
    try {
      const next = await call('engine-presets-default', expectedRevision === undefined ? { id: presetId } : { id: presetId, expectedRevision })
      if (selectSeq.current === seq) {
        presetsCache = next
        if (mounted.current) setData(next)
      }
    } catch (failure) {
      if (selectSeq.current === seq) {
        presetsCache = prevData
        if (mounted.current) {
          setData(prevData)
          setError(hostText(failure?.message ?? String(failure)))
          await load({ clearError: false })
        }
      }
    } finally {
      inFlightSelects.current = Math.max(0, inFlightSelects.current - 1)
    }
  }

  const openConfig = async (preset) => {
    if (readingId) return
    setReadingId(preset.id)
    setError('')
    try {
      const doc = await call('engine-presets-read', { id: preset.id })
      if (mounted.current) {
        const display = presetDisplayCopy(preset)
        setViewed({ id: preset.id, title: display.name, content: doc?.content ?? '' })
      }
    } catch (failure) {
      if (mounted.current) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (mounted.current) setReadingId('')
    }
  }

  const startCreator = async () => {
    if (creating || readOnly || !onStartPresetCreator) return
    setCreating(true)
    setError('')
    try {
      await onStartPresetCreator()
      close?.()
    } catch (failure) {
      if (mounted.current) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (mounted.current) setCreating(false)
    }
  }

  if (loading && !data) {
    return h('div', { className: 'dsb-engine-loading', role: 'status' }, t('Loading…'))
  }
  if (data && data.available === false) {
    return h('div', { className: 'dsb-engine-empty' }, t('Agent presets are not available on this host.'))
  }

  const presets = data?.presets ?? []
  const builtIn = presets.filter(isBuiltInPreset)
  const custom = presets.filter(preset => !isBuiltInPreset(preset))
  const canCreate = !readOnly && typeof onStartPresetCreator === 'function' && presets.some(preset => preset.id === 'cordis' && !preset.broken)

  const renderCard = (preset) => {
    const display = presetDisplayCopy(preset)
    const broken = Boolean(preset.broken)
    const canSelect = !preset.isDefault && !broken && !readOnly && Boolean(data?.writable)
    return h('li', {
      key: preset.id,
      className: 'dsb-preset-card',
      'data-preset-id': preset.id,
      'data-active': preset.isDefault ? '' : undefined,
      'data-broken': broken ? '' : undefined,
      'data-selectable': canSelect ? '' : undefined,
      onClick: canSelect ? () => { void selectDefault(preset.id) } : undefined,
    },
    h('div', { className: 'dsb-preset-body' },
      h('div', { className: 'dsb-preset-head' },
        h('div', { className: 'dsb-preset-identity' },
          h('span', { className: 'dsb-preset-name' }, display.name),
          broken ? h('span', { className: 'dsb-preset-badge is-broken' }, t('Failed to load')) : null)),
      h('p', { className: 'dsb-preset-desc' }, display.description),
      broken ? h('p', { className: 'dsb-preset-err', role: 'alert' }, preset.broken) : null),
    h('div', { className: 'dsb-preset-foot' },
      preset.isDefault
        ? h('span', { className: 'dsb-preset-state' }, h(CheckIcon), t('New task default'))
        : broken
          ? h('span', { className: 'dsb-preset-state' }, t('Failed to load'))
          : canSelect
            ? h('button', {
              type: 'button',
              className: 'dsb-preset-state dsb-preset-state-btn',
              'aria-pressed': false,
              onClick: (event) => {
                event.stopPropagation()
                void selectDefault(preset.id)
              },
            }, t('Set as new task default'))
            : h('span', { className: 'dsb-preset-state' }),
      h('button', {
        type: 'button',
        className: 'bt-mini dsb-preset-view',
        disabled: Boolean(readingId),
        onClick: (event) => {
          event.stopPropagation()
          void openConfig(preset)
        },
      }, h(CodeIcon), readingId === preset.id ? t('Loading…') : t('View configuration'))))
  }

  return h('div', { className: 'dsb-engine-page dsb-presets', 'data-engine-section': 'agent-presets' },
    h(StatusAlert, { error }),
    presets.length === 0
      ? h('div', { className: 'dsb-engine-empty' }, t('No agent presets found.'))
      : h(Fragment, null,
        builtIn.length > 0 ? h('section', { className: 'dsb-preset-group' },
          h('h3', { className: 'dsb-preset-group-title' }, t('Built-in')),
          h('ul', { className: 'dsb-preset-grid' }, builtIn.map(renderCard))) : null,
        (custom.length > 0 || canCreate) ? h('section', { className: 'dsb-preset-group' },
          h('h3', { className: 'dsb-preset-group-title' }, t('Custom')),
          custom.length > 0 ? h('ul', { className: 'dsb-preset-grid' }, custom.map(renderCard)) : null,
          canCreate ? h('button', {
            type: 'button',
            className: 'dsb-preset-creator',
            disabled: creating,
            onClick: () => { void startCreator() },
          }, h(PlusIcon), creating ? t('Loading…') : t('Let the agent help me create a preset')) : null) : null),
    viewed ? h(PresetConfigModal, { doc: viewed, onClose: () => setViewed(null) }) : null)
}

export function DefaultPermissionPresetItem({ readOnly = false }) {
  const { settingsData, busyKey, error, mutateField } = useEngineSettingsState({ active: true, readOnly })
  const [pendingDanger, setPendingDanger] = useState(null)
  const descriptor = useMemo(
    () => (settingsData?.namespaces ?? []).find(entry => entry?.ns === 'permission') ?? null,
    [settingsData],
  )

  const fields = useMemo(
    () => (descriptor ? extractSchemaFields(descriptor.schema, descriptor.value, descriptor.secrets, descriptor.ns) : []),
    [descriptor],
  )
  const hasDefaultPresetField = Boolean(
    descriptor
    && (fields.some(f => f.path.join('.') === 'defaultPreset')
      || readPath(descriptor.value, ['defaultPreset']) !== undefined
      || readPath(descriptor.base, ['defaultPreset']) !== undefined),
  )

  useEscape(() => setPendingDanger(null), Boolean(pendingDanger), { priority: ESCAPE_PRIORITY.INLINE_ACTION })

  if (!hasDefaultPresetField) return null

  const presetMap = (descriptor.value?.presets && typeof descriptor.value.presets === 'object' ? descriptor.value.presets : null)
    ?? (descriptor.base?.presets && typeof descriptor.base.presets === 'object' ? descriptor.base.presets : null)
    ?? { 'workspace-write': {}, 'danger-full-access': {} }
  const current = typeof descriptor.value?.defaultPreset === 'string' && descriptor.value.defaultPreset !== ''
    ? descriptor.value.defaultPreset
    : (typeof descriptor.base?.defaultPreset === 'string' && descriptor.base.defaultPreset !== ''
      ? descriptor.base.defaultPreset
      : Object.keys(presetMap)[0] ?? 'workspace-write')
  const keys = Object.keys(presetMap)
  if (current && !keys.includes(current)) keys.unshift(current)
  const catalog = {
    options: keys.map(value => ({ value, name: presetMap[value]?.name || value })),
  }
  const options = keys.map(value => ({ value, label: presetName(value, catalog), danger: presetDanger(value) }))
  const disabled = Boolean(busyKey) || readOnly || !settingsData?.writable

  const commit = (next) => {
    setPendingDanger(null)
    void mutateField(descriptor, { op: 'set', path: ['defaultPreset'], value: next })
  }

  return h('div', { className: 'dsb-engine-field-wrap', 'data-permission-default-preset': '' },
    h(EngineRow, { label: t('Default permissions') },
      h('div', { className: 'dsb-engine-inline' },
        h(SelectMenu, {
          'aria-label': t('Default permissions'),
          value: current,
          disabled,
          options,
          onChange: (next) => {
            if (next === current) return
            if (presetDanger(next)) { setPendingDanger(next); return }
            commit(next)
          },
        }))),
    pendingDanger ? h('div', { className: 'dsb-acct-confirm', role: 'alert' },
      h('span', { className: 'dsb-acct-confirm-msg' }, t('Edit files and run commands without asking.')),
      h('div', { className: 'dsb-engine-inline' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled, onClick: () => setPendingDanger(null) }, t('Cancel')),
        h('button', { type: 'button', className: 'bt-send bt-soft-sm dsb-risk-danger-btn', disabled, onClick: () => commit(pendingDanger) }, t('Confirm')))) : null,
    error ? h('div', { className: 'dsb-engine-field-err', role: 'alert' }, error) : null)
}
