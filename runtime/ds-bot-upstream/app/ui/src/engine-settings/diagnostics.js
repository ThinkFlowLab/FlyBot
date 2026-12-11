import { language, t } from '../../../../ds-bot/src/client/i18n.js'
import { ChevronDownIcon } from '../../../../ds-bot/src/client/icons.js'
import { createElement as h, useEffect, useMemo, useRef, useState } from 'react'
import { StagedSchemaGroupForm, StatusAlert } from './form.js'
import { PluginIconBox, PluginInventorySection, buildDiagnosticConfigItems, normalizeDetailTarget } from './inventory.js'
import { isBannedNamespace } from './schema.js'
import { useEngineSettingsState } from './state.js'
import { SubagentDetailForm } from './subagent.js'

export function EngineDiagnosticsSection({ readOnly = false, subTarget = null, openToken = 0, surfaceMode = 'bot', extraContent = null, summaryItems = null }) {
  const [open, setOpen] = useState(() => Boolean(openToken || subTarget))
  const [expandedIds, setExpandedIds] = useState(() => {
    const initial = subTarget === 'inventory' ? '' : normalizeDetailTarget(subTarget, surfaceMode)
    return initial ? new Set([initial]) : new Set()
  })
  const prevNav = useRef({ openToken, subTarget })
  const activeLang = language()

  useEffect(() => {
    if (prevNav.current.openToken !== openToken || prevNav.current.subTarget !== subTarget) {
      prevNav.current = { openToken, subTarget }
      if (openToken || subTarget) {
        setOpen(true)
        if (subTarget && subTarget !== 'inventory') {
          const target = normalizeDetailTarget(subTarget, surfaceMode)
          if (target) {
            setExpandedIds(prev => (prev.has(target) ? prev : new Set([...prev, target])))
          }
        }
      }
    } else {
      setExpandedIds((prev) => {
        let changed = false
        const next = new Set()
        for (const id of prev) {
          if (isBannedNamespace(id, surfaceMode)) changed = true
          else next.add(id)
        }
        return changed ? next : prev
      })
    }
  }, [openToken, subTarget, surfaceMode])

  const { settingsData, loading, busyKey, error, mutateField, saveNamespaces, openConfigFile } = useEngineSettingsState({ active: open, readOnly })

  const configItems = useMemo(() => {
    void activeLang
    return buildDiagnosticConfigItems(settingsData, surfaceMode)
  }, [settingsData, activeLang, surfaceMode])

  const collapsedSummary = (Array.isArray(summaryItems) && summaryItems.length > 0
    ? summaryItems
    : [t('Shell'), t('Agent loop'), t('Plugin list')]).join(' · ')
  const cfgDisabled = Boolean(busyKey) || readOnly || !settingsData?.writable

  return h('section', { className: 'bt-set-section dsb-diag-section', 'data-engine-diagnostics': '' },
    h('h3', null, t('Advanced')),
    h('div', { className: 'bt-set-card' },
      h('button', {
        type: 'button',
        className: 'bt-set-row bt-set-collapse',
        'aria-expanded': open,
        'data-engine-diagnostics-toggle': '',
        onClick: () => setOpen(cur => !cur),
      },
      h('span', { className: 'bt-set-copy' },
        h('span', { className: 'bt-set-collapse-title' }, t('Engine diagnostics')),
        h('span', { className: 'bt-set-hint' }, collapsedSummary)),
      h('span', { className: 'bt-chevron bt-collapse-chevron', 'data-open': open || undefined }, h(ChevronDownIcon))),
      open ? h('div', { className: 'dsb-diag-body' },
        h(StatusAlert, { error }),
        loading && !settingsData
          ? h('div', { className: 'dsb-engine-loading', role: 'status' }, t('Loading…'))
          : configItems.map((item) => {
            const isExpanded = expandedIds.has(item.id)
            return h('div', { key: item.id, className: 'dsb-diag-item', 'data-diagnostic-item': item.id },
              h('button', {
                type: 'button',
                className: 'dsb-plug-row dsb-diag-item-head',
                'data-builtin-config': item.id,
                'aria-expanded': isExpanded,
                onClick: () => setExpandedIds((prev) => {
                  const next = new Set(prev)
                  if (next.has(item.id)) next.delete(item.id)
                  else next.add(item.id)
                  return next
                }),
              },
              h(PluginIconBox, { fallback: h(item.icon) }),
              h('div', { className: 'dsb-plug-copy' },
                h('div', { className: 'dsb-plug-title-row' },
                  h('span', { className: 'dsb-plug-name' }, item.title))),
              h('span', { className: 'bt-chevron bt-collapse-chevron', 'data-open': isExpanded || undefined }, h(ChevronDownIcon))),
              isExpanded ? h('div', { className: 'dsb-diag-item-body' },
                item.id === 'subagent' && surfaceMode === 'agent'
                  ? h(SubagentDetailForm, {
                    entries: item.entries,
                    disabled: cfgDisabled,
                    readOnly,
                    writable: Boolean(settingsData?.writable),
                    onSaveNamespaces: saveNamespaces,
                  })
                  : h(StagedSchemaGroupForm, {
                    key: item.id,
                    groupKey: item.id,
                    entries: item.entries,
                    detailTitle: item.title,
                    disabled: cfgDisabled,
                    readOnly,
                    writable: Boolean(settingsData?.writable),
                    canOpenConfigFile: Boolean(settingsData?.documentPath),
                    configFilePath: settingsData?.documentPath || '',
                    openingConfigFile: busyKey === 'cfg:open-file',
                    onOpenConfigFile: () => { void openConfigFile() },
                    onSaveNamespaces: saveNamespaces,
                    onSecretMutate: (descriptor, op) => { void mutateField(descriptor, op) },
                  })) : null)
          }),
        h('div', { className: 'dsb-diag-inventory', 'data-diagnostic-item': 'inventory' },
          h(PluginInventorySection, { activeLang })),
        extraContent) : null))
}
