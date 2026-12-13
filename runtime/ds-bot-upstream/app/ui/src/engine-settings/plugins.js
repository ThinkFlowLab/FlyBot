import { call } from '../../../../ds-bot/src/client/api.js'
import { MAIN_LOOK } from '../../../../ds-bot/src/client/characters.js'
import { hostText, language, t } from '../../../../ds-bot/src/client/i18n.js'
import { ChevronDownIcon, ChevronLeftIcon, ChevronUpIcon, CodeIcon, FolderIcon, PaletteIcon, PlusIcon, PuzzleIcon, RefreshIcon } from '../../../../ds-bot/src/client/icons.js'
import { BotMark } from '../../../../ds-bot/src/client/mark.js'
import { ESCAPE_PRIORITY, useEscape } from '../../../../ds-bot/src/client/overlay-hooks.js'
import { SettingRow as EngineRow, SettingSection as EngineSection, Switch } from '../../../../ds-bot/src/client/ui/controls.js'
import { pluginRuntime, usePlugins } from '../plugin-runtime.js'
import { approveExternalUiPlugin, reloadExternalUiPlugins } from '../ui-plugin-loader.js'
import { createElement as h, Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { StagedSchemaGroupForm, StatusAlert } from './form.js'
import { PluginIconBox, buildDiagnosticConfigItems, normalizeDetailTarget } from './inventory.js'
import { EXPERIMENTAL_BUNDLES, EXTENSION_BUNDLES, MORE_BUNDLES, MORE_BUNDLE_SET, bundleDisplayMeta, configGroupsForSurface, isBannedNamespace, isCoreDsBotEntry, isExcludedBundle, namespaceTitle, resolveLocalizedMetaText } from './schema.js'
import { engineCaches } from './state.js'
import { SubagentDetailForm } from './subagent.js'

export function PluginsSettingsPage({ readOnly = false, subTarget = null, jump = 0, surfaceMode = 'bot', runtime = pluginRuntime, onlyWindowPlugins = false }) {
  const uiPlugins = usePlugins(runtime)
  const [data, setData] = useState(() => engineCaches.plugins)
  const [settingsData, setSettingsData] = useState(() => engineCaches.settings)
  const [loading, setLoading] = useState(() => !onlyWindowPlugins && !engineCaches.plugins && !engineCaches.settings)
  const [installOpen, setInstallOpen] = useState(false)
  const [spec, setSpec] = useState('')
  const [showMoreOptional, setShowMoreOptional] = useState(false)
  const [detailId, setDetailId] = useState(() => normalizeDetailTarget(subTarget, surfaceMode))
  const [busyKey, setBusyKey] = useState('')
  const [armedRemove, setArmedRemove] = useState('')
  const [armedExempt, setArmedExempt] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const activeLang = language()
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const prevNav = useRef({ subTarget, jump })
  useEffect(() => {
    if (prevNav.current.subTarget !== subTarget || prevNav.current.jump !== jump) {
      prevNav.current = { subTarget, jump }
      setDetailId(normalizeDetailTarget(subTarget, surfaceMode))
    } else if (detailId && isBannedNamespace(detailId, surfaceMode)) {
      setDetailId('')
    }
  }, [subTarget, jump, surfaceMode, detailId])

  useEscape(() => { setArmedRemove(''); setArmedExempt('') }, Boolean(armedRemove || armedExempt), { priority: ESCAPE_PRIORITY.INLINE_ACTION })

  const load = useCallback(async () => {
    if (!engineCaches.plugins && !engineCaches.settings) setLoading(true)
    setError('')
    try {
      const [pluginsRes, settingsRes] = await Promise.allSettled([
        call('engine-plugins-list'),
        call('engine-settings-list'),
      ])
      if (pluginsRes.status === 'fulfilled') engineCaches.plugins = pluginsRes.value
      if (settingsRes.status === 'fulfilled') engineCaches.settings = settingsRes.value
      if (!mounted.current) return
      if (pluginsRes.status === 'fulfilled') {
        setData(pluginsRes.value)
      } else {
        setError(hostText(pluginsRes.reason?.message ?? String(pluginsRes.reason)))
      }
      if (settingsRes.status === 'fulfilled') {
        setSettingsData(settingsRes.value)
      }
    } finally {
      if (mounted.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (onlyWindowPlugins) return
    void load()
  }, [load, onlyWindowPlugins])

  const noteOutcome = (res) => {
    if (res?.application === 'restart-required') setNotice(t('Restart required for this plugin change to take effect.'))
    else if (res?.error?.diagnostic) setError(res.error.diagnostic)
    else setNotice('')
  }

  const toggleBundle = async (bundle, enabled) => {
    if (busyKey || readOnly || isCoreDsBotEntry(bundle)) return
    setArmedRemove('')
    setArmedExempt('')
    setBusyKey(`bundle:${bundle.name}`)
    setError('')
    try {
      const res = await call('engine-plugins-toggle-bundle', { name: bundle.name, enabled })
      if (mounted.current) noteOutcome(res)
      await load()
      void reloadExternalUiPlugins(runtime)
    } catch (failure) {
      if (mounted.current) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (mounted.current) setBusyKey('')
    }
  }

  const toggleCustomPlugin = async (plugin, enabled) => {
    if (busyKey || readOnly || !plugin?.id || plugin.readOnlyReason) return
    setBusyKey(`plugin:${plugin.id}`)
    setError('')
    try {
      const res = await call('engine-plugins-toggle-plugin', { id: plugin.id, enabled })
      if (mounted.current) noteOutcome(res)
      await load()
    } catch (failure) {
      if (mounted.current) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (mounted.current) setBusyKey('')
    }
  }

  const exemptIncompatibleBundle = async (bundle) => {
    const first = Array.isArray(bundle?.error?.incompatible) ? bundle.error.incompatible[0] : null
    if (!first?.name || !first?.version || !first?.runtimeVersion || busyKey || readOnly) return
    setBusyKey(`exempt:${bundle.name}`)
    setError('')
    try {
      const res = await call('engine-plugins-exempt-version', {
        target: `${first.name}@${first.version}`,
        runtimeVersion: first.runtimeVersion,
        enabled: true,
        acceptRisk: true,
      })
      if (mounted.current) {
        setArmedExempt('')
        noteOutcome(res)
      }
      await load()
      void reloadExternalUiPlugins(runtime)
    } catch (failure) {
      if (mounted.current) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (mounted.current) setBusyKey('')
    }
  }

  const openUiPluginsFolder = async () => {
    if (busyKey || readOnly) return
    setBusyKey('ui-plugins:open')
    setError('')
    try {
      await call('engine-plugins-open-ui-dir')
    } catch (failure) {
      if (mounted.current) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (mounted.current) setBusyKey('')
    }
  }

  const reloadWindowPlugins = async () => {
    if (busyKey) return
    setBusyKey('ui-plugins:reload')
    setError('')
    try {
      const meta = await reloadExternalUiPlugins(runtime)
      if (mounted.current && meta?.error) setError(hostText(meta.error))
    } finally {
      if (mounted.current) setBusyKey('')
    }
  }

  const installBundle = async (event) => {
    event?.preventDefault?.()
    const clean = spec.trim()
    if (!clean || busyKey || readOnly) return
    setArmedRemove('')
    setArmedExempt('')
    setBusyKey('install')
    setError('')
    setNotice('')
    try {
      const res = await call('engine-plugins-install', { spec: clean, enabled: true })
      if (mounted.current) {
        setSpec('')
        setInstallOpen(false)
        noteOutcome(res)
      }
      await load()
      void reloadExternalUiPlugins(runtime)
    } catch (failure) {
      if (mounted.current) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (mounted.current) setBusyKey('')
    }
  }

  const removeBundle = async (bundle) => {
    if (busyKey || readOnly || !bundle.removable || isCoreDsBotEntry(bundle)) return
    setBusyKey(`remove:${bundle.name}`)
    setError('')
    try {
      const res = await call('engine-plugins-remove', { name: bundle.name })
      if (mounted.current) {
        setArmedRemove('')
        noteOutcome(res)
      }
      await load()
      void reloadExternalUiPlugins(runtime)
    } catch (failure) {
      if (mounted.current) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (mounted.current) setBusyKey('')
    }
  }

  const mutateField = async (descriptor, op) => {
    if (busyKey || readOnly || !settingsData?.writable) return
    const key = `cfg:${descriptor.ns}:${op.path.join('.')}`
    setBusyKey(key)
    setError('')
    try {
      const updated = await call('engine-settings-mutate', {
        ns: descriptor.ns,
        ops: [op],
        expectedRevision: descriptor.revision,
      })
      if (engineCaches.settings) {
        engineCaches.settings = {
          ...engineCaches.settings,
          namespaces: engineCaches.settings.namespaces.map(entry => (entry.ns === updated.ns ? updated : entry)),
        }
      }
      if (mounted.current) {
        setSettingsData(prev => (prev ? {
          ...prev,
          namespaces: prev.namespaces.map(entry => (entry.ns === updated.ns ? updated : entry)),
        } : prev))
      }
    } catch (failure) {
      if (mounted.current) setError(hostText(failure?.message ?? String(failure)))
      if (failure?.code === 'bot/stale') await load()
    } finally {
      if (mounted.current) setBusyKey('')
    }
  }

  const saveNamespaces = async (batch) => {
    if (busyKey || readOnly || !settingsData?.writable || !Array.isArray(batch) || batch.length === 0) return { ok: false, saved: [] }
    setBusyKey('cfg:batch')
    setError('')
    const saved = []
    try {
      for (const { descriptor, ops, expectedRevision } of batch) {
        if (!Array.isArray(ops) || ops.length === 0) continue
        const updated = await call('engine-settings-mutate', {
          ns: descriptor.ns,
          ops,
          expectedRevision: expectedRevision ?? descriptor.revision,
        })
        saved.push(descriptor.ns)
        if (engineCaches.settings) {
          engineCaches.settings = {
            ...engineCaches.settings,
            namespaces: engineCaches.settings.namespaces.map(entry => (entry.ns === updated.ns ? updated : entry)),
          }
        }
        if (mounted.current) {
          setSettingsData(prev => (prev ? {
            ...prev,
            namespaces: prev.namespaces.map(entry => (entry.ns === updated.ns ? updated : entry)),
          } : prev))
        }
      }
      return { ok: true, saved }
    } catch (failure) {
      if (mounted.current) setError(hostText(failure?.message ?? String(failure)))
      if (failure?.code === 'bot/stale') await load()
      return { ok: false, saved, stale: failure?.code === 'bot/stale' }
    } finally {
      if (mounted.current) setBusyKey('')
    }
  }

  const openConfigFile = async () => {
    if (busyKey || !settingsData?.documentPath) return
    setBusyKey('cfg:open-file')
    setError('')
    try {
      await call('engine-settings-open-file')
    } catch (failure) {
      if (mounted.current) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (mounted.current) setBusyKey('')
    }
  }

  const configItems = useMemo(() => {
    void activeLang
    return buildDiagnosticConfigItems(settingsData, surfaceMode)
  }, [settingsData, activeLang, surfaceMode])

  const { installedBundles, primaryOptional, moreOptional } = useMemo(() => {
    void activeLang
    const eligible = (data?.bundles ?? []).filter(entry => !isExcludedBundle(entry))
    const installed = []
    const optional = []
    for (const bundle of eligible) {
      const core = isCoreDsBotEntry(bundle)
      if (core || bundle.enabled || (!bundle.official && bundle.installed) || (bundle.installed && bundle.error)) {
        installed.push(bundle)
      } else if (bundle.official || EXTENSION_BUNDLES.includes(bundle.name) || MORE_BUNDLE_SET.has(bundle.name)) {
        if (bundle.listedByDefault !== false || EXTENSION_BUNDLES.includes(bundle.name) || MORE_BUNDLE_SET.has(bundle.name)) {
          optional.push(bundle)
        }
      }
    }
    installed.sort((a, b) => {
      const coreDiff = Number(isCoreDsBotEntry(b)) - Number(isCoreDsBotEntry(a))
      if (coreDiff !== 0) return coreDiff
      return bundleDisplayMeta(a, activeLang).title.localeCompare(bundleDisplayMeta(b, activeLang).title)
    })

    const primary = []
    const more = []
    for (const bundle of optional) {
      if (MORE_BUNDLE_SET.has(bundle.name)) more.push(bundle)
      else primary.push(bundle)
    }
    const rankIn = (list, name) => {
      const idx = list.indexOf(name)
      return idx === -1 ? list.length : idx
    }
    primary.sort((a, b) => {
      const diff = rankIn(EXTENSION_BUNDLES, a.name) - rankIn(EXTENSION_BUNDLES, b.name)
      if (diff !== 0) return diff
      return bundleDisplayMeta(a, activeLang).title.localeCompare(bundleDisplayMeta(b, activeLang).title)
    })
    more.sort((a, b) => rankIn(MORE_BUNDLES, a.name) - rankIn(MORE_BUNDLES, b.name))
    return { installedBundles: installed, primaryOptional: primary, moreOptional: more }
  }, [data, activeLang])

  const customPlugins = useMemo(() => (
    (data?.plugins ?? [])
      .filter(plugin => plugin && plugin.custom === true && !isCoreDsBotEntry(plugin))
      .sort((a, b) => String(a.name || a.id || a.moduleName).localeCompare(String(b.name || b.id || b.moduleName)))
  ), [data])

  const windowPluginRows = useMemo(() => (
    uiPlugins.filter(entry => entry.status === 'error' || entry.external === true)
  ), [uiPlugins])

  const activeDshClientPackages = useMemo(() => {
    const names = new Set()
    for (const entry of uiPlugins) {
      if (entry.kind === 'dsh-client' && entry.status === 'active' && typeof entry.packageName === 'string' && entry.packageName !== '') {
        names.add(entry.packageName)
      }
    }
    return names
  }, [uiPlugins])

  if (!onlyWindowPlugins && loading && !data && !settingsData && windowPluginRows.length === 0) {
    return h('div', { className: 'dsb-engine-loading', role: 'status' }, t('Loading…'))
  }

  // In-page built-in / plugin schema config drill-down view.
  if (detailId) {
    const activeItem = configItems.find(item => item.id === detailId)
    const fallbackGroup = configGroupsForSurface(surfaceMode).find(group => group.id === detailId)
    const detailTitle = activeItem?.title ?? (fallbackGroup ? t(fallbackGroup.titleKey) : namespaceTitle(detailId))
    const detailIcon = activeItem?.icon ?? fallbackGroup?.icon ?? CodeIcon
    const cfgDisabled = Boolean(busyKey) || readOnly || !settingsData?.writable
    return h('div', { className: 'dsb-engine-page', 'data-engine-section': 'plugins', 'data-plugin-detail': detailId },
      h('div', { className: 'dsb-plug-detail-sticky' },
        h('button', {
          type: 'button',
          className: 'dsb-plug-back',
          onClick: () => setDetailId(''),
        }, h(ChevronLeftIcon), t('Back to plugins')),
        h('span', { 'aria-hidden': true, style: { width: '1px', height: '16px', background: 'var(--bt-line-2)', flex: 'none' } }),
        h('div', { className: 'dsb-plug-detail-head' },
          h(PluginIconBox, { fallback: h(detailIcon) }),
          h('h3', { className: 'dsb-plug-detail-title' }, detailTitle))),
      h(StatusAlert, { error, notice }),
      loading && !settingsData
        ? h('div', { className: 'dsb-engine-loading', role: 'status' }, t('Loading…'))
        : !activeItem || activeItem.entries.length === 0
          ? h('div', { className: 'dsb-engine-empty' }, t('No engine configuration options available.'))
          : detailId === 'subagent' && surfaceMode === 'agent'
            ? h(SubagentDetailForm, {
              entries: activeItem.entries,
              disabled: cfgDisabled,
              readOnly,
              writable: Boolean(settingsData?.writable),
              onSaveNamespaces: saveNamespaces,
            })
            : h(StagedSchemaGroupForm, {
              key: detailId,
              groupKey: detailId,
              entries: activeItem.entries,
              detailTitle,
              disabled: cfgDisabled,
              readOnly,
              writable: Boolean(settingsData?.writable),
              canOpenConfigFile: Boolean(settingsData?.documentPath),
              configFilePath: settingsData?.documentPath || '',
              openingConfigFile: busyKey === 'cfg:open-file',
              onOpenConfigFile: () => { void openConfigFile() },
              onSaveNamespaces: saveNamespaces,
              onSecretMutate: (descriptor, op) => { void mutateField(descriptor, op) },
            }))
  }

  if (data && data.available === false && configItems.length === 0 && windowPluginRows.length === 0) {
    return h('div', { className: 'dsb-engine-empty' }, t('Plugin management is not available on this host.'))
  }

  const bundleErrorDetail = (bundle) => {
    const err = bundle?.error
    if (!err) return ''
    if (err.code === 'incompatible-version' && Array.isArray(err.incompatible) && err.incompatible.length > 0) {
      const item = err.incompatible[0]
      const reqs = Object.entries(item.requirements ?? {}).map(([k, v]) => `${k} ${v}`).join(', ')
      return reqs
        ? `${item.name}@${item.version} (${reqs}; DSH ${item.runtimeVersion})`
        : (err.diagnostic || '')
    }
    return typeof err.diagnostic === 'string' ? err.diagnostic : ''
  }

  const renderBundleRow = (bundle, { showExperimentalBadge = false } = {}) => {
    const core = isCoreDsBotEntry(bundle)
    const { title, description } = bundleDisplayMeta(bundle, activeLang)
    const armed = armedRemove === bundle.name
    const armedVersionExempt = armedExempt === bundle.name
    const removing = busyKey === `remove:${bundle.name}`
    const exempting = busyKey === `exempt:${bundle.name}`
    const unsupported = bundle.error?.code === 'unsupported-platform'
    const incompatible = bundle.error?.code === 'incompatible-version'
    const hasIncompatibleTarget = incompatible && Array.isArray(bundle.error?.incompatible) && bundle.error.incompatible.length > 0
    const experimental = EXPERIMENTAL_BUNDLES.has(bundle.name)
    const loadedDshClient = !core && activeDshClientPackages.has(bundle.name)
    const dshWebOnly = !core && !loadedDshClient && bundle.clientSurface === 'dsh-web-only'
    const hasDesktopUi = !core && (loadedDshClient || bundle.clientSurface === 'ds-bot' || bundle.clientSurface === 'both')
    const errorText = bundleErrorDetail(bundle)
    return h('div', { key: bundle.name, className: 'dsb-plug-row', 'data-plugin-bundle': bundle.name },
      h(PluginIconBox, {
        src: core ? null : bundle.meta?.icon,
        accent: core,
        fallback: core ? h(BotMark, { look: MAIN_LOOK, size: 20, live: false }) : h(PuzzleIcon),
      }),
      h('div', { className: 'dsb-plug-copy' },
        h('div', { className: 'dsb-plug-title-row' },
          h('span', { className: 'dsb-plug-name' }, title),
          bundle.version ? h('span', { className: 'dsb-plug-ver' }, `v${bundle.version}`) : null,
          experimental && !core && showExperimentalBadge ? h('span', { className: 'dsb-preset-badge' }, t('Experimental')) : null,
          hasDesktopUi ? h('span', { className: 'dsb-ui-plug-status', 'data-status': 'active' }, t('Desktop UI')) : null,
          dshWebOnly ? h('span', { className: 'dsb-ui-plug-status', 'data-status': 'warn' }, t('DSH Web UI only')) : null,
          incompatible ? h('span', { className: 'dsb-ui-plug-status', 'data-status': 'error' }, t('Incompatible')) : null,
          !incompatible && bundle.error ? h('span', { className: 'dsb-ui-plug-status', 'data-status': 'error' }, t('Failed to load')) : null),
        description ? h('span', { className: 'dsb-plug-desc' }, description) : null,
        dshWebOnly ? h('span', { className: 'dsb-plug-note', 'data-tone': 'warn' }, t('Host tools still run; DSH Web UI and skins are not loaded in Desktop.')) : null,
        errorText ? h('span', { className: 'dsb-plug-note', 'data-tone': 'error', role: 'alert' }, errorText) : null),
      h('div', { className: 'bt-set-control' },
        core
          ? h('span', { className: 'dsb-preset-badge', 'data-core-plugin': '' }, t('Core'))
          : h('div', { className: 'dsb-engine-inline' },
            hasIncompatibleTarget
              ? (armedVersionExempt
                ? h(Fragment, null,
                  h('button', {
                    type: 'button',
                    className: 'bt-soft bt-soft-sm',
                    'data-armed': '',
                    disabled: Boolean(busyKey) || readOnly,
                    onClick: () => { void exemptIncompatibleBundle(bundle) },
                  }, exempting ? t('Loading…') : t('Confirm allow')),
                  h('button', {
                    type: 'button',
                    className: 'bt-soft bt-soft-sm',
                    disabled: Boolean(busyKey) || readOnly,
                    onClick: () => setArmedExempt(''),
                  }, t('Cancel')))
                : h('button', {
                  type: 'button',
                  className: 'bt-soft bt-soft-sm',
                  disabled: Boolean(busyKey) || readOnly,
                  onClick: () => { setArmedRemove(''); setArmedExempt(bundle.name) },
                }, t('Allow for this version')))
              : null,
            bundle.removable
              ? (armed
                ? h(Fragment, null,
                  h('button', {
                    type: 'button',
                    className: 'bt-soft bt-soft-sm bt-danger',
                    'data-armed': '',
                    style: { background: 'var(--bt-danger-soft)' },
                    disabled: Boolean(busyKey) || readOnly,
                    onClick: () => { void removeBundle(bundle) },
                  }, removing ? t('Removing…') : t('Confirm remove')),
                  h('button', {
                    type: 'button',
                    className: 'bt-soft bt-soft-sm',
                    disabled: Boolean(busyKey) || readOnly,
                    onClick: () => setArmedRemove(''),
                  }, t('Cancel')))
                : h('button', {
                  type: 'button',
                  className: 'bt-soft bt-soft-sm bt-danger',
                  disabled: Boolean(busyKey) || readOnly,
                  onClick: () => { setArmedExempt(''); setArmedRemove(bundle.name) },
                }, t('Remove')))
              : null,
            h(Switch, {
              label: title,
              on: bundle.enabled,
              disabled: Boolean(busyKey) || readOnly || Boolean(bundle.readOnlyReason) || unsupported,
              onChange: next => { void toggleBundle(bundle, next) },
            }))))
  }

  const visibleOptional = primaryOptional.length === 0
    ? moreOptional
    : (showMoreOptional ? [...primaryOptional, ...moreOptional] : primaryOptional)
  const hasMoreToggle = primaryOptional.length > 0 && moreOptional.length > 0

  const uiPluginStatusLabel = (entry) => {
    if (entry && typeof entry === 'object') {
      if (entry.killed) return t('Stopped')
      if (entry.consentRequired) return t('Approval needed')
    }
    const status = typeof entry === 'string' ? entry : entry?.status
    if (status === 'active') return t('Active')
    if (status === 'error') return t('Failed to load')
    if (status === 'loading') return t('Loading…')
    if (status === 'idle') return t('Idle')
    if (status === 'disabled') return t('Disabled')
    return t('Waiting')
  }

  const approveWindowPlugin = async (entry) => {
    if (readOnly || busyKey) return
    setError('')
    setNotice('')
    setBusyKey(`ui-plugins:approve:${entry.id}`)
    try {
      await approveExternalUiPlugin(entry.id, runtime)
    } catch (err) {
      if (mounted.current) setError(hostText(err?.message ?? String(err)))
    } finally {
      if (mounted.current) setBusyKey('')
    }
  }

  const showWindowPluginsSection = windowPluginRows.length > 0 || (!onlyWindowPlugins && Boolean(data?.uiPluginsDir))

  const windowPluginsSection = showWindowPluginsSection ? h(EngineSection, {
    title: t('Window plugins'),
    action: h('div', { className: 'dsb-engine-inline' },
      data?.uiPluginsDir && !readOnly ? h('button', {
        type: 'button',
        className: 'bt-soft bt-soft-sm bt-with-icon',
        disabled: Boolean(busyKey),
        onClick: () => { void openUiPluginsFolder() },
      }, h(FolderIcon), t('Open folder')) : null,
      h('button', {
        type: 'button',
        className: 'bt-soft bt-soft-sm bt-with-icon',
        disabled: Boolean(busyKey),
        onClick: () => { void reloadWindowPlugins() },
      }, h(RefreshIcon), busyKey === 'ui-plugins:reload' ? t('Loading…') : t('Reload'))),
  },
  windowPluginRows.length > 0
    ? windowPluginRows.map(entry => h('div', { key: entry.id, className: 'dsb-plug-row', 'data-ui-plugin': entry.id, 'data-ui-plugin-status': entry.status },
      h(PluginIconBox, { fallback: entry.kind === 'theme' ? h(PaletteIcon) : h(PuzzleIcon) }),
      h('div', { className: 'dsb-plug-copy' },
        h('div', { className: 'dsb-plug-title-row' },
          h('span', { className: 'dsb-plug-name' }, entry.name || entry.id),
          entry.external ? h('span', { className: 'dsb-preset-badge' }, entry.kind === 'theme' ? t('Theme') : t('UI')) : null,
          entry.source === 'local' ? h('span', { className: 'dsb-plug-ver' }, t('Local')) : null,
          entry.packageName ? h('span', { className: 'dsb-plug-ver' }, entry.packageName) : null,
          h('span', { className: 'dsb-ui-plug-status', 'data-status': entry.killed ? 'error' : (entry.consentRequired ? 'warn' : entry.status) }, uiPluginStatusLabel(entry))),
        entry.error ? h('span', {
          className: 'dsb-plug-note',
          'data-tone': entry.consentRequired && !entry.killed ? 'warn' : 'error',
          ...(entry.consentRequired && !entry.killed ? {} : { role: 'alert' }),
        }, entry.error) : null),
      entry.consentRequired && !entry.killed
        ? h('div', { className: 'bt-set-control' },
          h('button', {
            type: 'button',
            className: 'bt-soft bt-soft-sm',
            disabled: Boolean(busyKey) || readOnly,
            onClick: () => { void approveWindowPlugin(entry) },
          }, busyKey === `ui-plugins:approve:${entry.id}` ? t('Approving…') : t('Approve')))
        : (entry.status === 'error' && !entry.killed
          ? h('div', { className: 'bt-set-control' },
            h('button', {
              type: 'button',
              className: 'bt-soft bt-soft-sm',
              onClick: () => {
                if (entry.external) {
                  void reloadExternalUiPlugins(runtime, { onlyId: entry.id }).then((meta) => {
                    if (mounted.current && meta?.error) setError(hostText(meta.error))
                  })
                } else {
                  runtime.retry(entry.id)
                }
              },
            }, t('Retry')))
          : null)))
    : h(EngineRow, { label: t('Folder'), hint: data?.uiPluginsDir || undefined })) : null

  if (onlyWindowPlugins) {
    if (!windowPluginsSection) return null
    return h(Fragment, null,
      h(StatusAlert, { error, notice }),
      windowPluginsSection)
  }

  return h('div', { className: 'dsb-engine-page', 'data-engine-section': 'plugins' },
    h(StatusAlert, { error, notice }),
    windowPluginsSection,
    customPlugins.length > 0 ? h(EngineSection, {
      title: t('Custom profile plugins'),
      action: settingsData?.documentPath && settingsData?.writable && !readOnly ? h('button', {
        type: 'button',
        className: 'bt-soft bt-soft-sm',
        disabled: Boolean(busyKey),
        onClick: () => { void openConfigFile() },
      }, t('Open config file')) : null,
    },
    customPlugins.map((plugin) => {
      const title = resolveLocalizedMetaText(plugin.meta?.title, activeLang) || plugin.name || plugin.patchId || plugin.id || plugin.moduleName
      const status = plugin.enabled === false ? 'disabled' : (plugin.status || 'inactive')
      const loadedDshClient = activeDshClientPackages.has(plugin.moduleName) || activeDshClientPackages.has(plugin.name)
      const dshWebOnly = !loadedDshClient && plugin.clientSurface === 'dsh-web-only'
      const errText = plugin.error?.diagnostic || ''
      return h('div', { key: plugin.id || plugin.moduleName, className: 'dsb-plug-row', 'data-custom-plugin': plugin.patchId || plugin.id || plugin.moduleName },
        h(PluginIconBox, { fallback: h(CodeIcon) }),
        h('div', { className: 'dsb-plug-copy' },
          h('div', { className: 'dsb-plug-title-row' },
            h('span', { className: 'dsb-plug-name' }, title),
            h('span', { className: 'dsb-ui-plug-status', 'data-status': status === 'error' ? 'error' : (status === 'active' ? 'active' : 'idle') }, uiPluginStatusLabel(status)),
            dshWebOnly ? h('span', { className: 'dsb-ui-plug-status', 'data-status': 'warn' }, t('DSH Web UI only')) : null),
          plugin.moduleName && plugin.moduleName !== title ? h('span', { className: 'dsb-plug-ver' }, plugin.moduleName) : null,
          dshWebOnly ? h('span', { className: 'dsb-plug-note', 'data-tone': 'warn' }, t('Host tools still run; DSH Web UI and skins are not loaded in Desktop.')) : null,
          errText ? h('span', { className: 'dsb-plug-note', 'data-tone': 'error', role: 'alert' }, errText) : null),
        h('div', { className: 'bt-set-control' },
          h(Switch, {
            label: title,
            on: plugin.enabled !== false,
            disabled: Boolean(busyKey) || readOnly || Boolean(plugin.readOnlyReason),
            onChange: next => { void toggleCustomPlugin(plugin, next) },
          })))
    })) : null,
    data?.available !== false ? h(EngineSection, {
      title: t('Installed plugins'),
      action: !readOnly ? h('button', {
        type: 'button',
        className: 'bt-soft bt-soft-sm bt-with-icon',
        'aria-expanded': installOpen,
        onClick: () => setInstallOpen(open => !open),
      }, h(PlusIcon), t('Add plugin')) : null,
    },
    installOpen ? h('form', { className: 'dsb-engine-install', onSubmit: installBundle },
      h('input', {
        className: 'bt-input',
        type: 'text',
        value: spec,
        disabled: Boolean(busyKey) || readOnly,
        placeholder: t('Package name or path…'),
        'aria-label': t('Package name or path…'),
        onChange: event => setSpec(event.target.value),
      }),
      h('button', {
        type: 'submit',
        className: 'bt-send bt-soft-sm',
        disabled: Boolean(busyKey) || readOnly || spec.trim() === '',
      }, busyKey === 'install' ? t('Installing…') : t('Install')),
      h('button', {
        type: 'button',
        className: 'bt-soft bt-soft-sm',
        disabled: Boolean(busyKey),
        onClick: () => { setInstallOpen(false); setSpec('') },
      }, t('Cancel'))) : null,
    installedBundles.length > 0
      ? installedBundles.map(bundle => renderBundleRow(bundle, { showExperimentalBadge: true }))
      : (loading && !data
        ? h('div', { className: 'dsb-engine-loading', role: 'status' }, t('Loading…'))
        : (!installOpen ? h('div', { className: 'dsb-engine-empty' }, t('No engine plugins installed.')) : null))) : null,
    visibleOptional.length > 0 ? h(EngineSection, { title: t('Experimental plugins') },
      visibleOptional.map(bundle => renderBundleRow(bundle, { showExperimentalBadge: false })),
      hasMoreToggle ? h('button', {
        type: 'button',
        className: 'dsb-plug-more-btn',
        'aria-expanded': showMoreOptional,
        onClick: () => setShowMoreOptional(open => !open),
      },
      showMoreOptional ? t('Show fewer') : t('More'),
      showMoreOptional ? h(ChevronUpIcon) : h(ChevronDownIcon)) : null) : null)
}
