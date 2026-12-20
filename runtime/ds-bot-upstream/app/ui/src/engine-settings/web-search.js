import { call } from '../../../../ds-bot/src/client/api.js'
import { hostText, language, t } from '../../../../ds-bot/src/client/i18n.js'
import { SelectMenu } from '../../../../ds-bot/src/client/select-menu.js'
import { SettingRow as EngineRow, SettingSection as EngineSection, Switch } from '../../../../ds-bot/src/client/ui/controls.js'
import { createElement as h, Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { EngineFormBar, ReadOnlyBanner, SchemaSecretField, StatusAlert, dropKeysFromMap } from './form.js'
import { CREDENTIAL_REF_RE, WEB_SEARCH_NAMESPACES, extractSchemaFields, fieldInputString, hasPath, readPath, validateNumberText } from './schema.js'
import { useEngineSettingsState } from './state.js'

const SEARCH_PROVIDER_ORDER = ['deepseek-search-api', 'deepseek-official']

const FETCH_PROVIDER_ORDER = ['auto', 'http', 'deepseek-fetch-api']

function webProviderLabel(kind, id, provider) {
  if (id === '') return t('Automatic')
  if (kind === 'search') {
    if (id === 'auto') return provider?.title || t('Automatic')
    if (id === 'deepseek-search-api') return t('DeepSeek Search API')
    if (id === 'deepseek-official') return t('DeepSeek Messages search')
  }
  if (kind === 'fetch') {
    if (id === 'auto') return provider?.title || t('Automatic')
    if (id === 'http') return t('Direct HTTP')
    if (id === 'deepseek-fetch-api') return t('DeepSeek Fetch API')
  }
  return provider?.title || id
}

function buildWebProviderOptions(kind, registered, currentId, baseId = '') {
  const list = Array.isArray(registered) ? registered : []
  const order = kind === 'search' ? SEARCH_PROVIDER_ORDER : FETCH_PROVIDER_ORDER
  const rank = id => {
    const idx = order.indexOf(id)
    return idx === -1 ? order.length : idx
  }
  const sorted = [...list].sort((a, b) => (rank(a.id) - rank(b.id)) || a.id.localeCompare(b.id))
  const hasAutoProvider = list.some(item => item?.id === 'auto')
  const includeUnsetAuto = (!baseId && !hasAutoProvider) || currentId === ''
  const unsetLabel = hasAutoProvider ? t('Default') : t('Automatic')
  const options = includeUnsetAuto ? [{ value: '', label: unsetLabel }] : []
  const seen = new Set(includeUnsetAuto ? [''] : [])
  for (const item of sorted) {
    if (!item?.id || seen.has(item.id)) continue
    seen.add(item.id)
    options.push({ value: item.id, label: webProviderLabel(kind, item.id, item) })
  }
  if (currentId && !seen.has(currentId)) {
    options.push({ value: currentId, label: `${webProviderLabel(kind, currentId, null)} (${t('Unavailable')})` })
  }
  return options
}

function billingOptions() {
  return [
    { value: 'auto', label: t('Automatic') },
    { value: 'account', label: t('DeepSeek account') },
    { value: 'api-key', label: t('API key') },
  ]
}

function CredentialRefRow({ refName, readOnly = false, fallbackField = null, fallbackDisabled = false, onFallbackMutate }) {
  const [state, setState] = useState({ status: 'loading', available: false, configured: false, writable: true, source: '', managedBy: '' })
  const [draft, setDraft] = useState('')
  const [revealed, setRevealed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const mounted = useRef(true)
  const describeSeq = useRef(0)

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const describe = useCallback(async () => {
    if (!refName) return
    const seq = ++describeSeq.current
    try {
      const res = await call('engine-credentials-describe', { refs: [refName] })
      if (!mounted.current || seq !== describeSeq.current) return
      if (res?.available !== true) {
        setState({ status: 'unavailable', available: false, configured: false, writable: true, source: '', managedBy: '' })
        return
      }
      const view = res?.views?.[refName]
      const managedBy = typeof view?.managedBy === 'string' ? view.managedBy : ''
      setState({
        status: 'ready',
        available: true,
        configured: Boolean(view?.configured),
        writable: view?.writable !== false && managedBy !== 'models',
        source: typeof view?.source === 'string' ? view.source : '',
        managedBy,
      })
    } catch (failure) {
      if (!mounted.current || seq !== describeSeq.current) return
      const msg = String(failure?.message ?? failure ?? '')
      if (/managed by model settings|Settings → Models/i.test(msg)) {
        setState({ status: 'ready', available: true, configured: false, writable: false, source: '', managedBy: 'models' })
      } else {
        setState({ status: 'unavailable', available: false, configured: false, writable: true, source: '', managedBy: '' })
      }
    }
  }, [refName])

  useEffect(() => {
    setDraft('')
    setRevealed(false)
    setErr('')
    void describe()
  }, [describe])

  if (state.status !== 'ready') {
    if (!fallbackField) return null
    return h('div', { className: 'dsb-engine-field-wrap' },
      h(EngineRow, { label: fallbackField.label },
        h(SchemaSecretField, { field: fallbackField, disabled: fallbackDisabled, onSave: onFallbackMutate })))
  }

  const modelManaged = state.managedBy === 'models'
  const locked = readOnly || busy || !state.writable || modelManaged
  const saveKey = async () => {
    const clean = draft.trim()
    if (!clean || locked) return
    setBusy(true)
    setErr('')
    try {
      const res = await call('engine-credentials-set', { ref: refName, value: clean })
      if (!mounted.current) return
      setDraft('')
      setRevealed(false)
      setState(prev => ({
        ...prev,
        configured: Boolean(res?.configured),
        writable: res?.writable !== false,
        source: typeof res?.source === 'string' ? res.source : prev.source,
      }))
    } catch (failure) {
      if (mounted.current) setErr(hostText(failure?.message ?? String(failure)))
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  const clearKey = async () => {
    if (locked || !state.configured || state.source === 'env') return
    setBusy(true)
    setErr('')
    try {
      const res = await call('engine-credentials-unset', { ref: refName })
      if (!mounted.current) return
      setState(prev => ({
        ...prev,
        configured: Boolean(res?.configured),
        writable: res?.writable !== false,
        source: typeof res?.source === 'string' ? res.source : '',
      }))
    } catch (failure) {
      if (mounted.current) setErr(hostText(failure?.message ?? String(failure)))
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  const envManaged = !modelManaged && (!state.writable || state.source === 'env')
  const statusTag = modelManaged
    ? t('Managed in Models')
    : envManaged
      ? t('Managed by environment')
      : state.configured ? t('Configured') : t('Not set')

  return h('div', { className: 'dsb-engine-field-wrap', 'data-credential-ref': refName, 'data-managed-by': modelManaged ? 'models' : undefined },
    h(EngineRow, { label: t('API key'), hint: refName },
      h('div', { className: 'dsb-engine-inline' },
        h('span', { className: 'dsb-ui-plug-status', 'data-status': state.configured ? 'active' : 'idle' }, statusTag),
        !modelManaged ? h('input', {
          className: 'bt-input dsb-engine-secret',
          type: revealed ? 'text' : 'password',
          autoComplete: 'off',
          'aria-label': t('API key'),
          disabled: locked,
          placeholder: state.configured ? '••••••••' : '',
          value: draft,
          onChange: event => { setDraft(event.target.value); setErr('') },
          onKeyDown: event => { if (event.key === 'Enter') { event.preventDefault(); void saveKey() } },
        }) : null,
        !modelManaged ? h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm',
          'aria-pressed': revealed,
          'data-credential-toggle': '',
          disabled: locked,
          onClick: () => setRevealed(prev => !prev),
        }, t(revealed ? 'Hide' : 'Show')) : null,
        !modelManaged ? h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm',
          disabled: locked || draft.trim() === '',
          onClick: () => { void saveKey() },
        }, t('Save')) : null,
        !modelManaged && state.configured && state.writable && state.source !== 'env'
          ? h('button', {
            type: 'button',
            className: 'bt-soft bt-soft-sm',
            disabled: locked,
            onClick: () => { void clearKey() },
          }, t('Clear'))
          : null)),
    err ? h('div', { className: 'dsb-engine-field-err', role: 'alert' }, err) : null)
}

function WebSearchDetailForm({ entries, disabled, readOnly = false, writable = true, onSaveNamespaces, onSecretMutate }) {
  const byNs = useMemo(() => new Map(entries.map(e => [e.descriptor.ns, e])), [entries])
  const webEntry = byNs.get('web')
  const apiEntry = byNs.get('web-deepseek-api')
  const legacyEntry = byNs.get('web-search-deepseek')

  const [providers, setProviders] = useState({ loaded: false, available: false, search: [], fetch: [], error: '' })
  const loadProviders = useCallback(async () => {
    try {
      const res = await call('engine-web-providers')
      setProviders({
        loaded: true,
        available: res?.available === true,
        search: Array.isArray(res?.search) ? res.search : [],
        fetch: Array.isArray(res?.fetch) ? res.fetch : [],
        error: '',
      })
    } catch (failure) {
      setProviders(prev => ({
        ...prev,
        loaded: true,
        error: hostText(failure?.message ?? String(failure)),
      }))
    }
  }, [])
  useEffect(() => { void loadProviders() }, [loadProviders])

  const storedSearchProvider = typeof webEntry?.descriptor?.value?.searchProvider === 'string'
    ? webEntry.descriptor.value.searchProvider
    : ''
  const storedFetchProvider = typeof webEntry?.descriptor?.value?.fetchProvider === 'string'
    ? webEntry.descriptor.value.fetchProvider
    : ''
  const storedCount = apiEntry?.descriptor?.value?.count
  const baseCount = readPath(apiEntry?.descriptor?.base, ['count']) ?? 10
  const storedSearchRps = apiEntry?.descriptor?.value?.searchRequestsPerSecond
  const baseSearchRps = readPath(apiEntry?.descriptor?.base, ['searchRequestsPerSecond']) ?? 5
  const storedSendOriginal = apiEntry?.descriptor?.value?.sendOriginalQuestion
  const baseSendOriginal = readPath(apiEntry?.descriptor?.base, ['sendOriginalQuestion']) ?? true
  const storedSearchBilling = apiEntry?.descriptor?.value?.searchBilling ?? 'auto'
  const baseSearchBilling = readPath(apiEntry?.descriptor?.base, ['searchBilling']) ?? 'auto'
  const storedFetchBilling = apiEntry?.descriptor?.value?.fetchBilling ?? 'auto'
  const baseFetchBilling = readPath(apiEntry?.descriptor?.base, ['fetchBilling']) ?? 'auto'
  const storedMaxUses = legacyEntry?.descriptor?.value?.maxUses
  const baseMaxUses = readPath(legacyEntry?.descriptor?.base, ['maxUses']) ?? 5
  const storedBaseUrl = legacyEntry?.descriptor?.value?.baseURL ?? ''
  const baseBaseUrl = readPath(legacyEntry?.descriptor?.base, ['baseURL']) ?? ''
  const storedLegacyModel = legacyEntry?.descriptor?.value?.model ?? ''
  const baseLegacyModel = readPath(legacyEntry?.descriptor?.base, ['model']) ?? ''
  const storedLegacyApiVersion = legacyEntry?.descriptor?.value?.apiVersion ?? ''
  const baseLegacyApiVersion = readPath(legacyEntry?.descriptor?.base, ['apiVersion']) ?? ''
  const storedLegacyMaxTokens = legacyEntry?.descriptor?.value?.maxTokens
  const baseLegacyMaxTokens = readPath(legacyEntry?.descriptor?.base, ['maxTokens']) ?? 4096
  const storedLegacyApiKeyEnv = typeof legacyEntry?.descriptor?.value?.apiKeyEnv === 'string'
    ? legacyEntry.descriptor.value.apiKeyEnv
    : ''
  const baseLegacyApiKeyEnv = (typeof readPath(legacyEntry?.descriptor?.base, ['apiKeyEnv']) === 'string' && readPath(legacyEntry?.descriptor?.base, ['apiKeyEnv']).trim() !== '')
    ? readPath(legacyEntry?.descriptor?.base, ['apiKeyEnv']).trim()
    : 'DEEPSEEK_API_KEY'
  const storedLegacyApiKeyRef = storedLegacyApiKeyEnv.trim() || baseLegacyApiKeyEnv

  const configuredSearchApiKeyEnv = typeof apiEntry?.descriptor?.value?.searchApiKeyEnv === 'string'
    ? apiEntry.descriptor.value.searchApiKeyEnv.trim()
    : ''
  const configuredFetchApiKeyEnv = typeof apiEntry?.descriptor?.value?.fetchApiKeyEnv === 'string'
    ? apiEntry.descriptor.value.fetchApiKeyEnv.trim()
    : ''
  const hasCustomSearchEndpoint = (typeof apiEntry?.descriptor?.value?.searchBaseURL === 'string' && apiEntry.descriptor.value.searchBaseURL.trim() !== '')
    || configuredSearchApiKeyEnv !== ''
  const hasCustomFetchEndpoint = (typeof apiEntry?.descriptor?.value?.fetchBaseURL === 'string' && apiEntry.descriptor.value.fetchBaseURL.trim() !== '')
    || configuredFetchApiKeyEnv !== ''

  const [overrides, setOverrides] = useState({})
  const [resetFlags, setResetFlags] = useState({})
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const savedTimer = useRef(0)

  useEffect(() => () => clearTimeout(savedTimer.current), [])

  const hasOv = key => Object.prototype.hasOwnProperty.call(overrides, key)
  const setField = (key, value) => {
    setSaved(false)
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
    setOverrides((prev) => {
      if (!Object.prototype.hasOwnProperty.call(prev, key)) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
    setResetFlags(prev => ({ ...prev, [key]: true }))
  }

  const baseSearchProvider = typeof webEntry?.descriptor?.base?.searchProvider === 'string'
    ? webEntry.descriptor.base.searchProvider
    : ''
  const baseFetchProvider = typeof webEntry?.descriptor?.base?.fetchProvider === 'string'
    ? webEntry.descriptor.base.fetchProvider
    : ''

  const searchProvider = resetFlags['web:searchProvider']
    ? baseSearchProvider
    : hasOv('web:searchProvider') ? overrides['web:searchProvider'] : storedSearchProvider
  const fetchProvider = resetFlags['web:fetchProvider']
    ? baseFetchProvider
    : hasOv('web:fetchProvider') ? overrides['web:fetchProvider'] : storedFetchProvider
  const countText = resetFlags['web-deepseek-api:count']
    ? String(baseCount)
    : hasOv('web-deepseek-api:count') ? overrides['web-deepseek-api:count'] : fieldInputString(storedCount ?? baseCount)
  const searchRpsText = resetFlags['web-deepseek-api:searchRequestsPerSecond']
    ? String(baseSearchRps)
    : hasOv('web-deepseek-api:searchRequestsPerSecond') ? overrides['web-deepseek-api:searchRequestsPerSecond'] : fieldInputString(storedSearchRps ?? baseSearchRps)
  const sendOriginalVal = resetFlags['web-deepseek-api:sendOriginalQuestion']
    ? Boolean(baseSendOriginal)
    : hasOv('web-deepseek-api:sendOriginalQuestion') ? Boolean(overrides['web-deepseek-api:sendOriginalQuestion']) : (storedSendOriginal !== false)
  const searchBilling = resetFlags['web-deepseek-api:searchBilling']
    ? baseSearchBilling
    : hasOv('web-deepseek-api:searchBilling') ? overrides['web-deepseek-api:searchBilling'] : storedSearchBilling
  const fetchBilling = resetFlags['web-deepseek-api:fetchBilling']
    ? baseFetchBilling
    : hasOv('web-deepseek-api:fetchBilling') ? overrides['web-deepseek-api:fetchBilling'] : storedFetchBilling
  const maxUsesText = resetFlags['web-search-deepseek:maxUses']
    ? String(baseMaxUses)
    : hasOv('web-search-deepseek:maxUses') ? overrides['web-search-deepseek:maxUses'] : fieldInputString(storedMaxUses ?? baseMaxUses)
  const baseUrlText = resetFlags['web-search-deepseek:baseURL']
    ? String(baseBaseUrl)
    : hasOv('web-search-deepseek:baseURL') ? overrides['web-search-deepseek:baseURL'] : storedBaseUrl
  const legacyModelText = resetFlags['web-search-deepseek:model']
    ? String(baseLegacyModel)
    : hasOv('web-search-deepseek:model') ? overrides['web-search-deepseek:model'] : storedLegacyModel
  const legacyApiVersionText = resetFlags['web-search-deepseek:apiVersion']
    ? String(baseLegacyApiVersion)
    : hasOv('web-search-deepseek:apiVersion') ? overrides['web-search-deepseek:apiVersion'] : storedLegacyApiVersion
  const legacyMaxTokensText = resetFlags['web-search-deepseek:maxTokens']
    ? String(baseLegacyMaxTokens)
    : hasOv('web-search-deepseek:maxTokens') ? overrides['web-search-deepseek:maxTokens'] : fieldInputString(storedLegacyMaxTokens ?? baseLegacyMaxTokens)
  const legacyApiKeyEnvText = resetFlags['web-search-deepseek:apiKeyEnv']
    ? baseLegacyApiKeyEnv
    : hasOv('web-search-deepseek:apiKeyEnv') ? overrides['web-search-deepseek:apiKeyEnv'] : storedLegacyApiKeyRef

  const resetDraft = useCallback(() => {
    setOverrides({})
    setResetFlags({})
  }, [])

  const searchOptions = useMemo(
    () => buildWebProviderOptions('search', providers.search, searchProvider, baseSearchProvider),
    [providers.search, searchProvider, baseSearchProvider],
  )
  const fetchOptions = useMemo(
    () => buildWebProviderOptions('fetch', providers.fetch, fetchProvider, baseFetchProvider),
    [providers.fetch, fetchProvider, baseFetchProvider],
  )

  // Only show provider-specific fields for the provider that will actually read them.
  // DS Bot's default `auto` runs `web-search-auto` / `web-fetch-auto`, which do not read
  // `web-deepseek-api` or `web-search-deepseek`.
  const showSearchApiFields = Boolean(apiEntry) && (searchProvider === 'deepseek-search-api' || (!providers.available && searchProvider === ''))
  const showLegacyFields = Boolean(legacyEntry) && (searchProvider === 'deepseek-official' || (!providers.available && searchProvider === ''))
  const showFetchApiFields = Boolean(apiEntry) && (fetchProvider === 'deepseek-fetch-api' || (!providers.available && fetchProvider === ''))

  const legacyFieldNames = useMemo(
    () => new Set((legacyEntry?.fields ?? []).map(f => f.path.join('.'))),
    [legacyEntry],
  )
  const hasSearchRpsField = storedSearchRps !== undefined || readPath(apiEntry?.descriptor?.base, ['searchRequestsPerSecond']) !== undefined
  const hasSendOriginalField = storedSendOriginal !== undefined || readPath(apiEntry?.descriptor?.base, ['sendOriginalQuestion']) !== undefined
  const hasLegacyModelField = legacyFieldNames.has('model') || storedLegacyModel !== '' || baseLegacyModel !== ''
  const hasLegacyApiVersionField = legacyFieldNames.has('apiVersion') || storedLegacyApiVersion !== '' || baseLegacyApiVersion !== ''
  const hasLegacyMaxTokensField = legacyFieldNames.has('maxTokens') || storedLegacyMaxTokens !== undefined || readPath(legacyEntry?.descriptor?.base, ['maxTokens']) !== undefined

  // Only validate and commit fields belonging to currently visible provider sections,
  // so switching away from a provider cannot leave Save blocked by a hidden error.
  const countCheck = showSearchApiFields ? validateNumberText(countText, { min: 1, max: 50, integer: true }) : { ok: true, empty: true }
  const searchRpsCheck = showSearchApiFields && hasSearchRpsField ? validateNumberText(searchRpsText, { min: 1, integer: true }) : { ok: true, empty: true }
  const maxUsesCheck = showLegacyFields ? validateNumberText(maxUsesText, { min: 1, integer: true }) : { ok: true, empty: true }
  const legacyMaxTokensCheck = showLegacyFields && hasLegacyMaxTokensField ? validateNumberText(legacyMaxTokensText, { min: 1, integer: true }) : { ok: true, empty: true }
  const legacyApiKeyEnvTrimmed = String(legacyApiKeyEnvText ?? '').trim()
  const legacyApiKeyEnvCheck = !showLegacyFields || legacyApiKeyEnvTrimmed === '' || CREDENTIAL_REF_RE.test(legacyApiKeyEnvTrimmed)
    ? { ok: true }
    : { ok: false, error: t('Enter letters, numbers, and underscores only') }

  const invalid = !countCheck.ok || !searchRpsCheck.ok || !maxUsesCheck.ok || !legacyMaxTokensCheck.ok || !legacyApiKeyEnvCheck.ok

  // Build ordered mutations: provider config namespaces first, then `web` selection last.
  // Track exact field keys per namespace so saving visible fields never discards unsaved edits
  // under hidden providers (or unrelated keys in a shared namespace).
  const pendingByNs = []
  const visibleKeys = new Set()
  if (apiEntry) {
    const ops = []
    const keys = []
    if (showSearchApiFields) {
      keys.push('web-deepseek-api:count')
      visibleKeys.add('web-deepseek-api:count')
      if (resetFlags['web-deepseek-api:count']) {
        if (hasPath(apiEntry.descriptor.user, ['count']) || storedCount !== baseCount) {
          ops.push({ op: 'unset', path: ['count'] })
        }
      } else if (countCheck.ok) {
        if (countCheck.empty && storedCount !== undefined) ops.push({ op: 'unset', path: ['count'] })
        else if (!countCheck.empty && countCheck.value !== storedCount) ops.push({ op: 'set', path: ['count'], value: countCheck.value })
      }
      if (hasSearchRpsField) {
        keys.push('web-deepseek-api:searchRequestsPerSecond')
        visibleKeys.add('web-deepseek-api:searchRequestsPerSecond')
        if (resetFlags['web-deepseek-api:searchRequestsPerSecond']) {
          if (hasPath(apiEntry.descriptor.user, ['searchRequestsPerSecond']) || storedSearchRps !== baseSearchRps) {
            ops.push({ op: 'unset', path: ['searchRequestsPerSecond'] })
          }
        } else if (searchRpsCheck.ok) {
          if (searchRpsCheck.empty && storedSearchRps !== undefined) ops.push({ op: 'unset', path: ['searchRequestsPerSecond'] })
          else if (!searchRpsCheck.empty && searchRpsCheck.value !== storedSearchRps) ops.push({ op: 'set', path: ['searchRequestsPerSecond'], value: searchRpsCheck.value })
        }
      }
      if (hasSendOriginalField) {
        keys.push('web-deepseek-api:sendOriginalQuestion')
        visibleKeys.add('web-deepseek-api:sendOriginalQuestion')
        if (resetFlags['web-deepseek-api:sendOriginalQuestion']) {
          if (hasPath(apiEntry.descriptor.user, ['sendOriginalQuestion']) || Boolean(storedSendOriginal) !== Boolean(baseSendOriginal)) {
            ops.push({ op: 'unset', path: ['sendOriginalQuestion'] })
          }
        } else if (sendOriginalVal !== (storedSendOriginal !== false)) {
          ops.push({ op: 'set', path: ['sendOriginalQuestion'], value: sendOriginalVal })
        }
      }
      if (!hasCustomSearchEndpoint) {
        keys.push('web-deepseek-api:searchBilling')
        visibleKeys.add('web-deepseek-api:searchBilling')
        if (resetFlags['web-deepseek-api:searchBilling']) {
          if (hasPath(apiEntry.descriptor.user, ['searchBilling']) || storedSearchBilling !== baseSearchBilling) {
            ops.push({ op: 'unset', path: ['searchBilling'] })
          }
        } else if (searchBilling !== storedSearchBilling) {
          ops.push({ op: 'set', path: ['searchBilling'], value: searchBilling })
        }
      }
    }
    if (showFetchApiFields && !hasCustomFetchEndpoint) {
      keys.push('web-deepseek-api:fetchBilling')
      visibleKeys.add('web-deepseek-api:fetchBilling')
      if (resetFlags['web-deepseek-api:fetchBilling']) {
        if (hasPath(apiEntry.descriptor.user, ['fetchBilling']) || storedFetchBilling !== baseFetchBilling) {
          ops.push({ op: 'unset', path: ['fetchBilling'] })
        }
      } else if (fetchBilling !== storedFetchBilling) {
        ops.push({ op: 'set', path: ['fetchBilling'], value: fetchBilling })
      }
    }
    if (ops.length > 0) pendingByNs.push({ descriptor: apiEntry.descriptor, ops, keys })
  }

  if (legacyEntry && showLegacyFields) {
    const ops = []
    const keys = ['web-search-deepseek:maxUses', 'web-search-deepseek:baseURL', 'web-search-deepseek:apiKeyEnv']
    visibleKeys.add('web-search-deepseek:maxUses')
    visibleKeys.add('web-search-deepseek:baseURL')
    visibleKeys.add('web-search-deepseek:apiKeyEnv')
    if (resetFlags['web-search-deepseek:maxUses']) {
      if (hasPath(legacyEntry.descriptor.user, ['maxUses']) || storedMaxUses !== baseMaxUses) {
        ops.push({ op: 'unset', path: ['maxUses'] })
      }
    } else if (maxUsesCheck.ok) {
      if (maxUsesCheck.empty && storedMaxUses !== undefined) ops.push({ op: 'unset', path: ['maxUses'] })
      else if (!maxUsesCheck.empty && maxUsesCheck.value !== storedMaxUses) ops.push({ op: 'set', path: ['maxUses'], value: maxUsesCheck.value })
    }
    if (resetFlags['web-search-deepseek:baseURL']) {
      if (hasPath(legacyEntry.descriptor.user, ['baseURL']) || storedBaseUrl !== baseBaseUrl) {
        ops.push({ op: 'unset', path: ['baseURL'] })
      }
    } else if (baseUrlText !== storedBaseUrl) {
      ops.push(baseUrlText.trim() === '' ? { op: 'unset', path: ['baseURL'] } : { op: 'set', path: ['baseURL'], value: baseUrlText.trim() })
    }
    if (resetFlags['web-search-deepseek:apiKeyEnv']) {
      if (hasPath(legacyEntry.descriptor.user, ['apiKeyEnv']) || (storedLegacyApiKeyEnv !== '' && storedLegacyApiKeyEnv !== baseLegacyApiKeyEnv)) {
        ops.push({ op: 'unset', path: ['apiKeyEnv'] })
      }
    } else if (legacyApiKeyEnvCheck.ok) {
      const effectiveNext = legacyApiKeyEnvTrimmed || baseLegacyApiKeyEnv
      if (effectiveNext !== storedLegacyApiKeyRef) {
        ops.push(effectiveNext === baseLegacyApiKeyEnv
          ? { op: 'unset', path: ['apiKeyEnv'] }
          : { op: 'set', path: ['apiKeyEnv'], value: effectiveNext })
      }
    }
    if (hasLegacyModelField) {
      keys.push('web-search-deepseek:model')
      visibleKeys.add('web-search-deepseek:model')
      if (resetFlags['web-search-deepseek:model']) {
        if (hasPath(legacyEntry.descriptor.user, ['model']) || storedLegacyModel !== baseLegacyModel) ops.push({ op: 'unset', path: ['model'] })
      } else if (legacyModelText !== storedLegacyModel) {
        ops.push(legacyModelText.trim() === '' ? { op: 'unset', path: ['model'] } : { op: 'set', path: ['model'], value: legacyModelText.trim() })
      }
    }
    if (hasLegacyApiVersionField) {
      keys.push('web-search-deepseek:apiVersion')
      visibleKeys.add('web-search-deepseek:apiVersion')
      if (resetFlags['web-search-deepseek:apiVersion']) {
        if (hasPath(legacyEntry.descriptor.user, ['apiVersion']) || storedLegacyApiVersion !== baseLegacyApiVersion) ops.push({ op: 'unset', path: ['apiVersion'] })
      } else if (legacyApiVersionText !== storedLegacyApiVersion) {
        ops.push(legacyApiVersionText.trim() === '' ? { op: 'unset', path: ['apiVersion'] } : { op: 'set', path: ['apiVersion'], value: legacyApiVersionText.trim() })
      }
    }
    if (hasLegacyMaxTokensField) {
      keys.push('web-search-deepseek:maxTokens')
      visibleKeys.add('web-search-deepseek:maxTokens')
      if (resetFlags['web-search-deepseek:maxTokens']) {
        if (hasPath(legacyEntry.descriptor.user, ['maxTokens']) || storedLegacyMaxTokens !== baseLegacyMaxTokens) ops.push({ op: 'unset', path: ['maxTokens'] })
      } else if (legacyMaxTokensCheck.ok) {
        if (legacyMaxTokensCheck.empty && storedLegacyMaxTokens !== undefined) ops.push({ op: 'unset', path: ['maxTokens'] })
        else if (!legacyMaxTokensCheck.empty && legacyMaxTokensCheck.value !== storedLegacyMaxTokens) ops.push({ op: 'set', path: ['maxTokens'], value: legacyMaxTokensCheck.value })
      }
    }
    if (ops.length > 0) pendingByNs.push({ descriptor: legacyEntry.descriptor, ops, keys })
  }

  if (webEntry) {
    const ops = []
    const keys = ['web:searchProvider', 'web:fetchProvider']
    visibleKeys.add('web:searchProvider')
    visibleKeys.add('web:fetchProvider')
    if (resetFlags['web:searchProvider']) {
      if (hasPath(webEntry.descriptor.user, ['searchProvider']) || storedSearchProvider !== baseSearchProvider) {
        ops.push({ op: 'unset', path: ['searchProvider'] })
      }
    } else if (searchProvider !== storedSearchProvider) {
      ops.push(searchProvider === '' || searchProvider === baseSearchProvider
        ? { op: 'unset', path: ['searchProvider'] }
        : { op: 'set', path: ['searchProvider'], value: searchProvider })
    }
    if (resetFlags['web:fetchProvider']) {
      if (hasPath(webEntry.descriptor.user, ['fetchProvider']) || storedFetchProvider !== baseFetchProvider) {
        ops.push({ op: 'unset', path: ['fetchProvider'] })
      }
    } else if (fetchProvider !== storedFetchProvider) {
      ops.push(fetchProvider === '' || fetchProvider === baseFetchProvider
        ? { op: 'unset', path: ['fetchProvider'] }
        : { op: 'set', path: ['fetchProvider'], value: fetchProvider })
    }
    if (ops.length > 0) pendingByNs.push({ descriptor: webEntry.descriptor, ops, keys })
  }

  const dirty = pendingByNs.length > 0 || invalid

  const handleSave = async () => {
    if (!dirty || invalid || saving || disabled || pendingByNs.length === 0) return
    setSaving(true)
    setSaved(false)
    try {
      const res = await onSaveNamespaces(pendingByNs)
      const ok = res === true || res?.ok === true
      const savedList = Array.isArray(res?.saved) ? res.saved : (ok ? pendingByNs.map(item => item.descriptor.ns) : [])
      const savedNs = new Set(savedList)
      const keysToClear = new Set()
      for (const item of pendingByNs) {
        if (!savedNs.has(item.descriptor.ns)) continue
        for (const key of item.keys ?? []) keysToClear.add(key)
      }
      if (ok) {
        for (const key of visibleKeys) keysToClear.add(key)
        if (keysToClear.size > 0) {
          setOverrides(prev => dropKeysFromMap(prev, keysToClear))
          setResetFlags(prev => dropKeysFromMap(prev, keysToClear))
        }
        setSaved(true)
        clearTimeout(savedTimer.current)
        savedTimer.current = setTimeout(() => setSaved(false), 2200)
      } else if (keysToClear.size > 0) {
        setOverrides(prev => dropKeysFromMap(prev, keysToClear))
        setResetFlags(prev => dropKeysFromMap(prev, keysToClear))
      }
    } finally {
      setSaving(false)
    }
  }

  const resettableKeys = []
  const pushResettable = (key, overridden, differs) => {
    if (!resetFlags[key] && (overridden || differs)) resettableKeys.push(key)
  }
  if (webEntry) {
    pushResettable('web:searchProvider', hasPath(webEntry.descriptor.user, ['searchProvider']), searchProvider !== baseSearchProvider)
    pushResettable('web:fetchProvider', hasPath(webEntry.descriptor.user, ['fetchProvider']), fetchProvider !== baseFetchProvider)
  }
  if (showSearchApiFields && apiEntry) {
    pushResettable('web-deepseek-api:count', hasPath(apiEntry.descriptor.user, ['count']), countText !== String(baseCount))
    if (hasSearchRpsField) pushResettable('web-deepseek-api:searchRequestsPerSecond', hasPath(apiEntry.descriptor.user, ['searchRequestsPerSecond']), searchRpsText !== String(baseSearchRps))
    if (hasSendOriginalField) pushResettable('web-deepseek-api:sendOriginalQuestion', hasPath(apiEntry.descriptor.user, ['sendOriginalQuestion']), sendOriginalVal !== Boolean(baseSendOriginal))
    if (!hasCustomSearchEndpoint) pushResettable('web-deepseek-api:searchBilling', hasPath(apiEntry.descriptor.user, ['searchBilling']), searchBilling !== baseSearchBilling)
  }
  if (showFetchApiFields && apiEntry && !hasCustomFetchEndpoint) {
    pushResettable('web-deepseek-api:fetchBilling', hasPath(apiEntry.descriptor.user, ['fetchBilling']), fetchBilling !== baseFetchBilling)
  }
  if (showLegacyFields && legacyEntry) {
    pushResettable('web-search-deepseek:maxUses', hasPath(legacyEntry.descriptor.user, ['maxUses']), maxUsesText !== String(baseMaxUses))
    pushResettable('web-search-deepseek:baseURL', hasPath(legacyEntry.descriptor.user, ['baseURL']), baseUrlText !== String(baseBaseUrl))
    pushResettable('web-search-deepseek:apiKeyEnv', hasPath(legacyEntry.descriptor.user, ['apiKeyEnv']), legacyApiKeyEnvText !== baseLegacyApiKeyEnv)
    if (hasLegacyModelField) pushResettable('web-search-deepseek:model', hasPath(legacyEntry.descriptor.user, ['model']), legacyModelText !== String(baseLegacyModel))
    if (hasLegacyApiVersionField) pushResettable('web-search-deepseek:apiVersion', hasPath(legacyEntry.descriptor.user, ['apiVersion']), legacyApiVersionText !== String(baseLegacyApiVersion))
    if (hasLegacyMaxTokensField) pushResettable('web-search-deepseek:maxTokens', hasPath(legacyEntry.descriptor.user, ['maxTokens']), legacyMaxTokensText !== String(baseLegacyMaxTokens))
  }
  const handleResetAll = () => {
    if (resettableKeys.length === 0) return
    setSaved(false)
    setOverrides(prev => dropKeysFromMap(prev, new Set(resettableKeys)))
    setResetFlags((prev) => {
      const next = { ...prev }
      for (const key of resettableKeys) next[key] = true
      return next
    })
  }

  const legacySecretField = legacyEntry?.fields?.find(f => f.kind === 'secret') ?? null
  const searchApiKeyRef = configuredSearchApiKeyEnv || (searchBilling === 'api-key' ? 'DEEPSEEK_API_KEY' : '')
  const fetchApiKeyRef = configuredFetchApiKeyEnv || (fetchBilling === 'api-key' ? 'DEEPSEEK_API_KEY' : '')
  const hasUnsavedLegacyApiKeyEnv = (legacyApiKeyEnvTrimmed || baseLegacyApiKeyEnv) !== storedLegacyApiKeyRef
  const billingChoices = billingOptions()
  const resetBtnFor = (key, overridden, differs) => (
    !resetFlags[key] && (overridden || differs)
      ? h('button', {
        type: 'button',
        className: 'bt-mini',
        disabled: disabled || saving,
        onClick: () => stageFieldReset(key),
      }, t('Reset'))
      : null
  )

  return h(Fragment, null,
    h(ReadOnlyBanner, { readOnly, writable }),
    providers.error ? h('div', { className: 'dsb-slot-error', role: 'alert' },
      h('span', null, providers.error),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => { void loadProviders() } }, t('Retry'))) : null,
    h(EngineSection, { title: t('Search') },
      webEntry ? h('div', { className: 'dsb-engine-field-wrap' },
        h(EngineRow, { label: t('Search provider'), settingId: 'ws-search-provider' },
          h(SelectMenu, {
            'aria-label': t('Search provider'),
            value: searchProvider,
            disabled: disabled || saving,
            options: searchOptions,
            onChange: next => setField('web:searchProvider', next),
          }))) : null,
      showSearchApiFields ? h(Fragment, null,
        h('div', { className: 'dsb-engine-field-wrap' },
          h(EngineRow, { label: t('Results per search'), settingId: 'ws-results-per-search' },
            h('div', { className: 'dsb-engine-inline' },
              resetBtnFor('web-deepseek-api:count', hasPath(apiEntry.descriptor.user, ['count']), countText !== String(baseCount)),
              h('input', {
                className: 'bt-input bt-set-number',
                type: 'number',
                min: 1,
                max: 50,
                step: 1,
                disabled: disabled || saving,
                'aria-label': t('Results per search'),
                'aria-invalid': !countCheck.ok ? true : undefined,
                value: countText,
                onChange: event => setField('web-deepseek-api:count', event.target.value),
              }))),
          !countCheck.ok ? h('div', { className: 'dsb-engine-field-err', role: 'alert' }, countCheck.error) : null),
        hasSearchRpsField ? h('div', { className: 'dsb-engine-field-wrap' },
          h(EngineRow, { label: t('Search requests per second'), settingId: 'ws-rate-limit' },
            h('div', { className: 'dsb-engine-inline' },
              resetBtnFor('web-deepseek-api:searchRequestsPerSecond', hasPath(apiEntry.descriptor.user, ['searchRequestsPerSecond']), searchRpsText !== String(baseSearchRps)),
              h('input', {
                className: 'bt-input bt-set-number',
                type: 'number',
                min: 1,
                step: 1,
                disabled: disabled || saving,
                'aria-label': t('Search requests per second'),
                'aria-invalid': !searchRpsCheck.ok ? true : undefined,
                value: searchRpsText,
                onChange: event => setField('web-deepseek-api:searchRequestsPerSecond', event.target.value),
              }))),
          !searchRpsCheck.ok ? h('div', { className: 'dsb-engine-field-err', role: 'alert' }, searchRpsCheck.error) : null) : null,
        hasSendOriginalField ? h('div', { className: 'dsb-engine-field-wrap' },
          h(EngineRow, { label: t('Send original question'), settingId: 'ws-send-original' },
            h('div', { className: 'dsb-engine-inline' },
              resetBtnFor('web-deepseek-api:sendOriginalQuestion', hasPath(apiEntry.descriptor.user, ['sendOriginalQuestion']), sendOriginalVal !== Boolean(baseSendOriginal)),
              h(Switch, {
                label: t('Send original question'),
                on: sendOriginalVal,
                disabled: disabled || saving,
                onChange: next => setField('web-deepseek-api:sendOriginalQuestion', next),
              })))) : null,
        h('div', { className: 'dsb-engine-field-wrap' },
          h(EngineRow, { label: t('Search billing'), settingId: 'ws-search-billing' },
            h('div', { className: 'dsb-engine-inline' },
              hasCustomSearchEndpoint
                ? h('span', { className: 'dsb-engine-override-tag' }, t('Custom endpoint'))
                : resetBtnFor('web-deepseek-api:searchBilling', hasPath(apiEntry.descriptor.user, ['searchBilling']), searchBilling !== baseSearchBilling),
              h(SelectMenu, {
                'aria-label': t('Search billing'),
                value: searchBilling,
                disabled: disabled || saving || hasCustomSearchEndpoint,
                options: billingChoices,
                onChange: next => setField('web-deepseek-api:searchBilling', next),
              })))),
        searchApiKeyRef ? h(CredentialRefRow, {
          key: `search:${searchApiKeyRef}`,
          refName: searchApiKeyRef,
          readOnly: disabled || saving,
        }) : null) : null,
      showLegacyFields ? h(Fragment, null,
        h('div', { className: 'dsb-engine-field-wrap' },
          h(EngineRow, { label: t('Max searches per request') },
            h('div', { className: 'dsb-engine-inline' },
              resetBtnFor('web-search-deepseek:maxUses', hasPath(legacyEntry.descriptor.user, ['maxUses']), maxUsesText !== String(baseMaxUses)),
              h('input', {
                className: 'bt-input bt-set-number',
                type: 'number',
                min: 1,
                step: 1,
                disabled: disabled || saving,
                'aria-label': t('Max searches per request'),
                'aria-invalid': !maxUsesCheck.ok ? true : undefined,
                value: maxUsesText,
                onChange: event => setField('web-search-deepseek:maxUses', event.target.value),
              }))),
          !maxUsesCheck.ok ? h('div', { className: 'dsb-engine-field-err', role: 'alert' }, maxUsesCheck.error) : null),
        h('div', { className: 'dsb-engine-field-wrap' },
          h(EngineRow, { label: t('Base URL') },
            h('div', { className: 'dsb-engine-inline' },
              resetBtnFor('web-search-deepseek:baseURL', hasPath(legacyEntry.descriptor.user, ['baseURL']), baseUrlText !== String(baseBaseUrl)),
              h('input', {
                className: 'bt-input dsb-engine-text',
                type: 'text',
                disabled: disabled || saving,
                'aria-label': t('Base URL'),
                value: baseUrlText,
                onChange: event => setField('web-search-deepseek:baseURL', event.target.value),
              })))),
        hasLegacyModelField ? h('div', { className: 'dsb-engine-field-wrap' },
          h(EngineRow, { label: t('Model') },
            h('div', { className: 'dsb-engine-inline' },
              resetBtnFor('web-search-deepseek:model', hasPath(legacyEntry.descriptor.user, ['model']), legacyModelText !== String(baseLegacyModel)),
              h('input', {
                className: 'bt-input dsb-engine-text',
                type: 'text',
                disabled: disabled || saving,
                'aria-label': t('Model'),
                value: legacyModelText,
                onChange: event => setField('web-search-deepseek:model', event.target.value),
              })))) : null,
        hasLegacyApiVersionField ? h('div', { className: 'dsb-engine-field-wrap' },
          h(EngineRow, { label: t('API version') },
            h('div', { className: 'dsb-engine-inline' },
              resetBtnFor('web-search-deepseek:apiVersion', hasPath(legacyEntry.descriptor.user, ['apiVersion']), legacyApiVersionText !== String(baseLegacyApiVersion)),
              h('input', {
                className: 'bt-input dsb-engine-text',
                type: 'text',
                disabled: disabled || saving,
                'aria-label': t('API version'),
                value: legacyApiVersionText,
                onChange: event => setField('web-search-deepseek:apiVersion', event.target.value),
              })))) : null,
        hasLegacyMaxTokensField ? h('div', { className: 'dsb-engine-field-wrap' },
          h(EngineRow, { label: t('Max tokens') },
            h('div', { className: 'dsb-engine-inline' },
              resetBtnFor('web-search-deepseek:maxTokens', hasPath(legacyEntry.descriptor.user, ['maxTokens']), legacyMaxTokensText !== String(baseLegacyMaxTokens)),
              h('input', {
                className: 'bt-input bt-set-number',
                type: 'number',
                min: 1,
                step: 1,
                disabled: disabled || saving,
                'aria-label': t('Max tokens'),
                'aria-invalid': !legacyMaxTokensCheck.ok ? true : undefined,
                value: legacyMaxTokensText,
                onChange: event => setField('web-search-deepseek:maxTokens', event.target.value),
              }))),
          !legacyMaxTokensCheck.ok ? h('div', { className: 'dsb-engine-field-err', role: 'alert' }, legacyMaxTokensCheck.error) : null) : null,
        h('div', { className: 'dsb-engine-field-wrap' },
          h(EngineRow, { label: t('Credential name') },
            h('div', { className: 'dsb-engine-inline' },
              resetBtnFor('web-search-deepseek:apiKeyEnv', hasPath(legacyEntry.descriptor.user, ['apiKeyEnv']), legacyApiKeyEnvText !== baseLegacyApiKeyEnv),
              h('input', {
                className: 'bt-input dsb-engine-text',
                type: 'text',
                autoComplete: 'off',
                spellCheck: false,
                disabled: disabled || saving,
                'aria-label': t('Credential name'),
                'aria-invalid': !legacyApiKeyEnvCheck.ok ? true : undefined,
                value: legacyApiKeyEnvText,
                onChange: event => setField('web-search-deepseek:apiKeyEnv', event.target.value),
              }))),
          !legacyApiKeyEnvCheck.ok ? h('div', { className: 'dsb-engine-field-err', role: 'alert' }, legacyApiKeyEnvCheck.error) : null),
        h(CredentialRefRow, {
          key: `legacy:${storedLegacyApiKeyRef}`,
          refName: storedLegacyApiKeyRef,
          readOnly: disabled || saving || hasUnsavedLegacyApiKeyEnv,
          fallbackField: legacySecretField,
          fallbackDisabled: disabled || saving,
          onFallbackMutate: op => onSecretMutate(legacyEntry.descriptor, op),
        })) : null),
    (webEntry || showFetchApiFields) ? h(EngineSection, { title: t('Web fetch') },
      webEntry ? h('div', { className: 'dsb-engine-field-wrap' },
        h(EngineRow, { label: t('Fetch provider'), settingId: 'ws-fetch-provider' },
          h(SelectMenu, {
            'aria-label': t('Fetch provider'),
            value: fetchProvider,
            disabled: disabled || saving,
            options: fetchOptions,
            onChange: next => setField('web:fetchProvider', next),
          }))) : null,
      showFetchApiFields ? h(Fragment, null,
        h('div', { className: 'dsb-engine-field-wrap' },
          h(EngineRow, { label: t('Fetch billing'), settingId: 'ws-fetch-billing' },
            h('div', { className: 'dsb-engine-inline' },
              hasCustomFetchEndpoint
                ? h('span', { className: 'dsb-engine-override-tag' }, t('Custom endpoint'))
                : resetBtnFor('web-deepseek-api:fetchBilling', hasPath(apiEntry.descriptor.user, ['fetchBilling']), fetchBilling !== baseFetchBilling),
              h(SelectMenu, {
                'aria-label': t('Fetch billing'),
                value: fetchBilling,
                disabled: disabled || saving || hasCustomFetchEndpoint,
                options: billingChoices,
                onChange: next => setField('web-deepseek-api:fetchBilling', next),
              })))),
        fetchApiKeyRef ? h(CredentialRefRow, {
          key: `fetch:${fetchApiKeyRef}`,
          refName: fetchApiKeyRef,
          readOnly: disabled || saving,
        }) : null) : null) : null,
    h(EngineFormBar, {
      dirty,
      invalid,
      saving,
      saved,
      disabled,
      canResetAll: resettableKeys.length > 0,
      onResetAll: handleResetAll,
      onSave: () => { void handleSave() },
      onDiscard: () => { resetDraft(); setSaved(false) },
    }))
}

export function WebSearchSettingsPage({ readOnly = false }) {
  const { settingsData, loading, busyKey, error, mutateField, saveNamespaces } = useEngineSettingsState({ active: true, readOnly })
  const activeLang = language()

  const entries = useMemo(() => {
    void activeLang
    const byNs = new Map((settingsData?.namespaces ?? []).filter(Boolean).map(entry => [entry.ns, entry]))
    const out = []
    for (const ns of WEB_SEARCH_NAMESPACES) {
      const descriptor = byNs.get(ns)
      if (!descriptor) continue
      const fields = extractSchemaFields(descriptor.schema, descriptor.value, descriptor.secrets, descriptor.ns)
      out.push({ descriptor, fields })
    }
    return out
  }, [settingsData, activeLang])

  if (loading && !settingsData) {
    return h('div', { className: 'dsb-engine-loading', role: 'status' }, t('Loading…'))
  }

  const cfgDisabled = Boolean(busyKey) || readOnly || !settingsData?.writable

  return h('div', { className: 'dsb-engine-page', 'data-engine-section': 'web-search' },
    h(StatusAlert, { error }),
    entries.length === 0
      ? h('div', { className: 'dsb-engine-empty' }, t('No engine configuration options available.'))
      : h(WebSearchDetailForm, {
        key: 'web-search',
        entries,
        disabled: cfgDisabled,
        readOnly,
        writable: Boolean(settingsData?.writable),
        onSaveNamespaces: saveNamespaces,
        onSecretMutate: (descriptor, op) => { void mutateField(descriptor, op) },
      }))
}
