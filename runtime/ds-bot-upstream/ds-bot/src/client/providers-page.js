// Settings → Models → Providers: the model providers DSH serves, one page each for its
// key, endpoint, models and retry policy, and the providers it can add. DSH keeps all of
// it; a key only ever travels from these inputs to the host, and a stored key comes back
// only as the store's masked preview.
import { createElement as h, useEffect, useRef, useState } from 'react'
import { BotAvatar } from './mark.js'
import { ArrowUpRightIcon, BoltIcon, CheckIcon, ChevronRightIcon, CloseIcon, EyeIcon, HideIcon, PlusIcon, SearchIcon, SpinnerIcon, TrashIcon } from './icons.js'
import { KeyIcon, MaskedInput } from './secret-card.js'
import { SPRING_SHAPE, SPRING_TAP, Segmented } from './motion.js'
import { reducedMotion } from './effects.js'
import { isLocalRoute } from './agent-routes.js'
import { PROVIDER_LOGO_CSS, ProviderLogo, matchProviderId } from './provider-logos.js'
import { SelectMenu } from './select-menu.js'
import { Dialog } from './ui/dialog.js'
import { hostText, t } from './i18n.js'
import { ChatGPTSettings } from './chatgpt-settings.js'
import { XaiPlanSettings } from './xai-plan-settings.js'
import { MODEL_EDITOR_CSS, ModelsEditor, formatLatency, modelRows } from './model-editor.js'
import { RETRY_EDITOR_CSS, RetryEditor } from './retry-editor.js'
import { lruGet, lruSet } from './lru.js'

const PROTOCOL_NAMES = {
  'openai-completions': 'OpenAI Chat Completions',
  'openai-responses': 'OpenAI Responses',
  'anthropic-messages': 'Anthropic Messages',
  'google-generative-ai': 'Google Gemini',
}
const PROVIDER_LABELS = {
  openai: 'OpenAI',
  'openai-chatgpt': 'ChatGPT Plan',
  anthropic: 'Anthropic',
  google: 'Google',
  xai: 'SpaceXSI',
  'xai-plan': 'SpaceXSI Plan',
  deepseek: 'DeepSeek API',
  openrouter: 'OpenRouter',
  opencode: 'OpenCode Zen',
  'opencode-go': 'OpenCode Go',
  modelgo: 'ModelGo',
  stepfun: 'StepFun',
  'stepfun-cn': 'StepFun CN',
  'stepfun-plan': 'StepFun Step Plan',
  'stepfun-plan-cn': 'StepFun Step Plan CN',
  xiaomi: 'Xiaomi MiMo',
  'xiaomi-token-plan-cn': 'Xiaomi MiMo Token Plan CN',
  'xiaomi-token-plan-sgp': 'Xiaomi MiMo Token Plan SGP',
  'xiaomi-token-plan-ams': 'Xiaomi MiMo Token Plan AMS',
  minimax: 'MiniMax',
  'minimax-cn': 'MiniMax CN',
  'minimax-token-plan': 'MiniMax Token Plan',
  'minimax-token-plan-cn': 'MiniMax Token Plan CN',
  moonshotai: 'Moonshot (Kimi)',
  'moonshotai-cn': 'Moonshot (Kimi) CN',
  'kimi-coding': 'Kimi Code CN',
  'kimi-coding-global': 'Kimi Code',
  zai: 'Z.AI Coding Plan',
  'zai-coding-cn': 'Zhipu Coding Plan CN',
  'zai-api': 'Z.AI',
  'zai-api-cn': 'Zhipu (GLM) CN',
  qwen: 'Qwen (DashScope)',
  'qwen-cn': 'Qwen (DashScope) CN',
  'qwen-token-plan': 'Qwen Token Plan Team',
  'qwen-token-plan-cn': 'Qwen Token Plan Team CN',
  'qwen-token-plan-individual': 'Qwen Token Plan Individual',
  'qwen-token-plan-individual-cn': 'Qwen Token Plan Individual CN',
  'volcengine-cn': 'Volcengine Ark CN',
  'volcengine-coding-cn': 'Volcengine Ark Coding Plan CN',
  byteplus: 'BytePlus ModelArk',
  'byteplus-coding': 'BytePlus ModelArk Coding Plan',
  siliconflow: 'SiliconFlow',
  'siliconflow-cn': 'SiliconFlow CN',
  'ant-ling': 'Ant Ling',
  'amazon-bedrock': 'Amazon Bedrock',
  azure: 'Azure OpenAI',
  baseten: 'Baseten',
  cerebras: 'Cerebras',
  'cloudflare-ai-gateway': 'Cloudflare AI Gateway',
  'cloudflare-workers-ai': 'Cloudflare Workers AI',
  fireworks: 'Fireworks AI',
  'github-copilot': 'GitHub Copilot',
  'google-vertex': 'Google Vertex AI',
  groq: 'Groq',
  huggingface: 'Hugging Face',
  meta: 'Meta',
  mistral: 'Mistral',
  nvidia: 'NVIDIA',
  radius: 'Radius',
  together: 'Together AI',
  typesafe: 'TypeSafe',
  'vercel-ai-gateway': 'Vercel AI Gateway',
}
const providerLabel = (id, name) => (name && name !== id ? name : (PROVIDER_LABELS[id] ?? name ?? id))
const PLAN_LABELS = {
  subscription: 'Subscription',
  'token-plan': 'Token Plan',
  'coding-plan': 'Coding Plan',
  team: 'Team plan',
  individual: 'Individual',
}
function tileSubtitle(option) {
  if (!option?.showSub) return ''
  const parts = []
  if (option.region === 'cn') parts.push(t('CN'))
  else if (option.region === 'global' && option.regionDetail === 'sgp') parts.push(t('Global (SGP)'))
  else if (option.region === 'global' && option.regionDetail === 'ams') parts.push(t('Europe (AMS)'))
  else if (option.region === 'global' && option.dualRegion) parts.push(t('Global'))
  if (option.planLabel && PLAN_LABELS[option.planLabel]) parts.push(t(PLAN_LABELS[option.planLabel]))
  else if (option.billing === 'api') parts.push(t('API'))
  return parts.join(' · ')
}
const isPlanOption = option => option?.billing === 'token-plan' || option?.billing === 'subscription' || option?.auth === 'chatgpt' || option?.auth === 'xai-plan'
const matchesBilling = (option, filter) => (filter === 'all' ? true : filter === 'plan' ? isPlanOption(option) : !isPlanOption(option))
const matchesRegion = (option, filter) => {
  if (filter === 'all') return true
  if (option?.region === 'both') return true
  if (filter === 'cn') return option?.region === 'cn'
  return option?.region !== 'cn'
}
const tileDisplayName = option => option?.tileName || providerLabel(option.id, option.name)
const compareByRegionOrder = (a, b) => {
  const rank = (option) => {
    if (option.region === 'cn') return 2
    if (option.regionDetail === 'ams') return 1
    return 0
  }
  return rank(a) - rank(b)
}
const compareOptions = (a, b) => {
  const byTile = tileDisplayName(a).localeCompare(tileDisplayName(b))
  if (byTile !== 0) return byTile
  const byRegion = compareByRegionOrder(a, b)
  if (byRegion !== 0) return byRegion
  return providerLabel(a.id, a.name).localeCompare(providerLabel(b.id, b.name))
}
// Anthropic's SDK appends /v1/messages itself, Gemini takes /v1beta, and OpenAI takes /v1.
const ENDPOINT_HINTS = {
  'anthropic-messages': 'https://gateway.example',
  'google-generative-ai': 'https://generativelanguage.googleapis.com/v1beta',
}
const ROUTE_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/
// pi-ai's Gemini protocol needs a key, and sends only these thinking levels, each
// under its own name.
const GEMINI = 'google-generative-ai'
const GEMINI_LEVELS = ['minimal', 'low', 'medium', 'high']
const geminiLevelsOf = detail => (Array.isArray(detail?.models?.geminiLevels) && detail.models.geminiLevels.length > 0 ? detail.models.geminiLevels : GEMINI_LEVELS)
// A model list moved onto Gemini keeps only the levels Gemini sends.
const toGemini = (models, levels = GEMINI_LEVELS) => (Array.isArray(models) ? models.map((model) => {
  const efforts = model?.reasoningEfforts
  if (!efforts || typeof efforts !== 'object') return model
  const kept = levels.filter(level => Object.hasOwn(efforts, level))
  const { reasoningEfforts: _old, ...rest } = model
  return kept.length > 0 ? { ...rest, reasoningEfforts: Object.fromEntries(kept.map(level => [level, level])) } : rest
}) : models)
const MASK_BY_CSS = typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('-webkit-text-security', 'disc')

// A failure in the interface language; the page's error line shows it.
export const translated = promise => Promise.resolve(promise).catch((failure) => { throw new Error(hostText(failure?.message ?? String(failure))) })

// A model list edit as rows: `existing` was served before, `selected` stays after.
function draftSummary(draft) {
  const selected = draft.rows.filter(row => row.selected)
  return {
    selected,
    added: selected.filter(row => !row.existing).length,
    removed: draft.rows.filter(row => row.existing && !row.selected).length,
  }
}

const isLocalBot = bot => bot.engine !== undefined || isLocalRoute(bot.model ?? bot.appliedModel)

function catalogAfterSave(provider, draft, roster) {
  const before = Array.isArray(roster?.models) ? roster.models : []
  const known = new Map(before.map(entry => [entry.ref, entry]))
  const replacement = draftSummary(draft).selected.map((row) => {
    const ref = `${provider.id}/${row.id}`
    const entry = known.get(ref)
    if (entry !== undefined) return { ...entry, name: row.returned ? row.model?.name ?? row.id : entry.name }
    return {
      ref, provider: provider.id, providerName: provider.name, id: row.id,
      name: row.model?.name ?? row.id,
      ...(provider.key?.configured === false ? { needsKey: true } : {}),
    }
  })
  const out = []
  let placed = false
  for (const entry of before) {
    if (entry.provider === provider.id) {
      if (!placed) { out.push(...replacement); placed = true }
      continue
    }
    out.push(entry)
  }
  if (!placed) out.push(...replacement)
  return out
}

const usableModel = entries => entries.filter(entry => entry.needsKey !== true && !isLocalRoute(entry.ref))

// The model desiredModel() gives this Bot once the draft is saved: its own model while
// the catalog still serves it, else its last applied model while usable, else the
// default model (or the first usable one when the default is gone).
function nextModel(bot, entries, roster) {
  if (!bot.model) return undefined
  const own = entries.find(entry => entry.ref === bot.model)
  if (own !== undefined) return own
  const usable = usableModel(entries)
  const applied = bot.appliedModel === undefined ? undefined : usable.find(entry => entry.ref === bot.appliedModel)
  if (applied !== undefined) return applied
  const configured = Object.hasOwn(roster ?? {}, 'profileDefaultModel') ? roster.profileDefaultModel : roster?.defaultModel
  return usable.find(entry => entry.ref === configured) ?? usable[0]
}

// What saving this draft would do to each Bot that names a removed model. A model-backed
// Bot moves to the model desiredModel() picks; without a usable model it fails. A
// local-agent Bot keeps its own model and is listed only so it is not warned about.
export function fallbacksFor(provider, draft, roster) {
  const entries = catalogAfterSave(provider, draft, roster)
  const removed = new Set()
  for (const row of draft.rows) {
    if (row.existing && !row.selected) removed.add(row.model.ref ?? `${provider.id}/${row.id}`)
  }
  const seen = new Set()
  const switching = []
  const failed = []
  const local = []
  for (const bot of roster?.bots ?? []) {
    if (seen.has(bot.id) || (!removed.has(bot.model) && !removed.has(bot.appliedModel))) continue
    seen.add(bot.id)
    if (isLocalBot(bot)) { local.push(bot); continue }
    const target = nextModel(bot, entries, roster)
    if (target === undefined) failed.push(bot)
    else if (target.ref !== (bot.model ?? bot.appliedModel)) switching.push({ ...bot, target })
  }
  return { switching, failed, local }
}

// The Bots whose model this provider serves, a few faces deep.
export const usersOf = (provider, roster) => {
  const refs = new Set(provider.models.map(model => model.ref))
  return (roster?.bots ?? []).filter(bot => refs.has(bot.model ?? bot.appliedModel))
}
export function UsedBy({ bots, size = 20, max = 4 }) {
  if (bots.length === 0) return null
  const names = bots.map(bot => bot.name).join(t(', '))
  return h('span', { className: 'bt-used-by', role: 'img', 'aria-label': t('Used by {names}', { names }), title: names },
    bots.slice(0, max).map(bot => h('span', { key: bot.id, className: 'bt-used-by-face' }, h(BotAvatar, { bot, size, badge: false, live: false }))),
    bots.length > max ? h('span', { className: 'bt-used-by-more' }, `+${bots.length - max}`) : null)
}

// Overview's one-line key form for a provider that still needs its key.
export function KeyEditor({ provider, apply, actions, compact = false }) {
  const [value, setValue] = useState('')
  const [saved, setSaved] = useState(false)
  const ready = value.trim() !== ''
  const save = () => {
    if (!ready) return
    void apply(actions.setProviderKey(provider.id, value)).then((ok) => { if (ok) { setValue(''); setSaved(true) } })
  }
  const edit = (next) => { setValue(next); setSaved(false) }
  const label = t('{provider} API key', { provider: provider.name })
  return h('div', { className: compact ? 'bt-secret-inline bt-key-compact' : 'bt-secret-inline' },
    h('label', { className: 'bt-q-field bt-secret-field' }, h(KeyIcon), h(MaskedInput, { value, onChange: edit, onEnter: save, label })),
    h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: !ready, onClick: save }, saved ? h(CheckIcon) : t('Save')))
}

function Logo({ id, name, model, size = 32 }) {
  const logoId = matchProviderId({ provider: id, providerName: name, model: model?.ref, name: model?.name })
  const mark = logoId ? h(ProviderLogo, { provider: id, providerName: name, model: model?.ref, name: model?.name, size: Math.round(size * 0.62) }) : null
  const monogram = (String(name || id).match(/[\p{L}\p{N}]/u)?.[0] ?? '?').toUpperCase()
  return h('span', { className: 'bt-pv-logo', 'data-size': size, 'data-provider': logoId ?? undefined, 'aria-hidden': true }, mark ?? monogram)
}

function keyState(key) {
  if (key === null || key === undefined) return null
  if (!key.configured) return ['missing', t('Needs an API key')]
  return key.writable ? ['set', t('Key set')] : ['outside', t('Key set outside DS Bot')]
}

// ---------------------------------------------------------------------------------------
// The list.

export function ProvidersPage({ actions, roster, Section }) {
  const [view, setView] = useState(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    void translated(actions.providers()).then((next) => { if (live) setView(next) }, (failure) => { if (live) setError(failure.message) })
    return () => { live = false }
  }, [])
  if (error) return h('p', { className: 'bt-set-hint', 'data-error': '' }, error)
  if (view === null) return h(Skeleton, { rows: 3 })
  if (!view.available) return h('p', { className: 'bt-set-hint' }, t('This DSH cannot set up model providers.'))
  const open = id => actions.openSettings('models', `provider:${id}`)
  const addBtn = view.addable.length > 0 || view.protocols?.length > 0
    ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon', 'data-tour': 'provider-add', onClick: () => actions.openSettings('models', 'add') }, h(PlusIcon), t('Add a provider'))
    : null
  return h(Section, { title: t('Model providers · {count}', { count: view.providers.length }), action: addBtn, tour: 'provider-list', className: 'bt-pv-list' },
    view.providers.map(provider => h(ProviderRow, { key: provider.id, provider, roster, onOpen: () => open(provider.id) })))
}

function SponsoredTag() {
  return h('span', { className: 'bt-tag bt-pv-sponsored' }, t('Sponsored'))
}

export function ProviderRow({ provider, roster, onOpen }) {
  const isPlan = provider.auth === 'chatgpt' || provider.auth === 'xai-plan'
  const state = isPlan ? null : keyState(provider.key)
  const count = provider.models.length
  // A provider waiting for its key serves nothing yet; its state says so.
  const hint = provider.error ?? (count > 0 ? t('{count} models', { count }) : state?.[0] === 'missing' ? '' : t('No models'))
  return h('button', { type: 'button', className: 'bt-set-row bt-pv-row', onClick: onOpen },
    h(Logo, { id: provider.id, name: provider.name, model: provider.models?.[0] }),
    h('span', { className: 'bt-set-copy' },
      h('span', { className: 'bt-pv-row-title' },
        h('span', { className: 'bt-pv-row-name' }, providerLabel(provider.id, provider.name)),
        provider.sponsored ? h(SponsoredTag) : null,
        provider.custom && !provider.preset && provider.name !== provider.id ? h('code', { className: 'bt-pv-row-id' }, provider.id) : null),
      hint ? h('span', { className: 'bt-set-hint', 'data-error': provider.error ? '' : undefined }, hint) : null),
    h('span', { className: 'bt-set-control' },
      h(UsedBy, { bots: usersOf(provider, roster) }),
      state ? h('span', { className: 'bt-pv-state', 'data-state': state[0], title: state[1] }, h('span', { className: 'bt-pv-state-text' }, state[1])) : null,
      h('span', { className: 'bt-pv-chevron', 'aria-hidden': true }, h(ChevronRightIcon))))
}

function Skeleton({ rows = 2 }) {
  return h('div', { className: 'bt-pv-skeleton', 'aria-busy': true, 'aria-label': t('Loading…') },
    Array.from({ length: rows }, (_, index) => h('div', { key: index, className: 'bt-pv-skeleton-row' }, h('span'), h('span'))))
}

// ---------------------------------------------------------------------------------------
// One provider's page: `provider:<id>` edits it, `new:<id>` adds one from DSH's list,
// `custom` declares an endpoint DSH ships nothing about, `add` chooses which.

export function ProviderPage({ route, actions, roster }) {
  if (route === 'add') return h(AddChooser, { actions })
  const [kind, id] = route === 'custom' ? ['custom', ''] : route.split(/:(.*)/s)
  return h(ProviderEditor, { key: route, kind, id, actions, roster })
}

function AddChooser({ actions }) {
  const [view, setView] = useState(null)
  const [query, setQuery] = useState('')
  const [billingFilter, setBillingFilter] = useState('all')
  const [regionFilter, setRegionFilter] = useState('all')
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    void translated(actions.providers()).then((next) => { if (live) setView(next) }, (failure) => { if (live) setError(failure.message) })
    return () => { live = false }
  }, [])
  if (error) return h('p', { className: 'bt-set-hint', 'data-error': '' }, error)
  if (view === null) return h(Skeleton, { rows: 4 })
  const needle = query.trim().toLowerCase()
  const tokens = needle === '' ? [] : needle.split(/\s+/).filter(Boolean)
  const addable = view.addable ?? []
  const hasFilters = addable.some(option => option.billing !== undefined || option.region !== undefined)
  const byPopularThenName = (a, b) => {
    const ra = typeof a.popular === 'number' ? a.popular : Infinity
    const rb = typeof b.popular === 'number' ? b.popular : Infinity
    if (ra !== rb) return ra - rb
    return compareOptions(a, b)
  }
  const matchesQuery = (option) => {
    if (tokens.length === 0) return true
    const haystack = [
      option.id,
      option.name,
      option.tileName,
      providerLabel(option.id, option.name),
      tileSubtitle(option),
      ...(Array.isArray(option.aliases) ? option.aliases : []),
    ].filter(Boolean).join(' ').toLowerCase()
    return tokens.every(token => haystack.includes(token))
  }
  const tile = (option) => {
    const sub = tileSubtitle(option)
    return h('button', { key: option.id, type: 'button', role: 'listitem', className: 'bt-pv-tile', onClick: () => actions.openSettings('models', `new:${option.id}`) },
      h(Logo, { id: option.id, name: option.name, size: 32 }),
      h('span', { className: 'bt-pv-tile-copy' },
        h('span', { className: 'bt-pv-tile-head' },
          h('span', { className: 'bt-pv-tile-name' }, tileDisplayName(option)),
          option.sponsored ? h(SponsoredTag) : null),
        sub ? h('span', { className: 'bt-pv-tile-sub' }, sub) : null))
  }
  const customTile = h('button', { type: 'button', className: 'bt-pv-tile bt-pv-tile-custom', onClick: () => actions.openSettings('models', 'custom') },
    h('span', { className: 'bt-pv-logo bt-pv-logo-plus', 'data-size': 36, 'aria-hidden': true }, h(PlusIcon)),
    h('span', { className: 'bt-pv-tile-copy' },
      h('span', { className: 'bt-pv-tile-name' }, t('Custom API')),
      h('span', { className: 'bt-pv-tile-sub' }, (view.protocols ?? []).map(api => PROTOCOL_NAMES[api]?.split(' ')[0] ?? api).filter((item, index, list) => list.indexOf(item) === index).join(' · '))),
    h('span', { className: 'bt-pv-chevron', 'aria-hidden': true }, h(ChevronRightIcon)))
  const searchBar = h('label', { className: 'bt-pv-search bt-pv-search-lg' }, h(SearchIcon),
    h('input', { autoFocus: true, value: query, placeholder: t('Search providers'), 'aria-label': t('Search providers'), spellCheck: false, onChange: event => setQuery(event.target.value) }))
  const filterBar = hasFilters ? h('div', { className: 'bt-pv-filters' },
    h(Segmented, { label: t('Plan type'), value: billingFilter, className: 'bt-pv-filter-seg' },
      [['all', 'All'], ['api', 'API'], ['plan', 'Token Plan']].map(([value, label]) => h('button', {
        key: value, type: 'button', 'aria-pressed': billingFilter === value, onClick: () => setBillingFilter(value),
      }, t(label)))),
    h(Segmented, { label: t('Region'), value: regionFilter, className: 'bt-pv-filter-seg' },
      [['all', 'All regions'], ['global', 'Global'], ['cn', 'CN']].map(([value, label]) => h('button', {
        key: value, type: 'button', 'aria-pressed': regionFilter === value, onClick: () => setRegionFilter(value),
      }, t(label))))) : null
  const filtered = tokens.length > 0 || billingFilter !== 'all' || regionFilter !== 'all'
  if (filtered) {
    const matched = [...addable]
      .filter(option => matchesBilling(option, billingFilter) && matchesRegion(option, regionFilter) && matchesQuery(option))
      .sort(byPopularThenName)
    return h('div', { className: 'bt-pv-add-page' },
      searchBar,
      filterBar,
      matched.length > 0 ? h('div', { className: 'bt-pv-grid-tiles', role: 'list' }, matched.map(tile))
        : h('div', { className: 'bt-pv-empty' }, t('No provider matches')),
      customTile)
  }
  const popular = addable.filter(option => typeof option.popular === 'number').sort((a, b) => a.popular - b.popular)
  const rest = addable.filter(option => typeof option.popular !== 'number').sort(compareOptions)
  return h('div', { className: 'bt-pv-add-page' },
    searchBar,
    filterBar,
    popular.length > 0 ? h('section', { className: 'bt-pv-add-group' },
      h('h3', { className: 'bt-pv-add-heading' }, t('Popular')),
      h('div', { className: 'bt-pv-grid-tiles bt-pv-grid-popular', role: 'list' }, popular.map(tile))) : null,
    customTile,
    rest.length > 0 ? h('section', { className: 'bt-pv-add-group' },
      popular.length > 0 ? h('h3', { className: 'bt-pv-add-heading' }, t('More providers')) : null,
      h('div', { className: 'bt-pv-grid-tiles', role: 'list' }, rest.map(tile))) : null)
}

// Drafts outlive a visit to another page until the window reloads; a typed key does not.
// A draft holds while the provider reads as it did when the draft began: an edit to
// another provider moves the shared revision but not this one.
const drafts = new Map()
const MAX_PROVIDER_DRAFTS = 64

function initialDraft(detail, kind) {
  return {
    id: '',
    key: '',
    displayName: detail.displayName?.value ?? '',
    baseURL: detail.baseURL?.value ?? '',
    api: detail.api?.value || (kind === 'custom' ? detail.api?.choices?.[0] ?? '' : ''),
    models: kind === 'custom'
      ? []
      : (Array.isArray(detail.models?.user) ? detail.models.user : (detail.preset && kind === 'new' ? [] : undefined)),
    overrides: detail.models?.overrides ?? undefined,
    retry: detail.retry?.value ?? undefined,
  }
}

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

// The fields a save sends: what differs from the page as it opened; null puts a field
// back to what it inherits.
function patchOf(detail, base, draft) {
  const patch = {}
  const fields = detail.fields ?? []
  const text = (field, value) => {
    if (!fields.includes(field) || same(base[field], value)) return
    patch[field] = value.trim() === '' ? null : value.trim()
  }
  text('displayName', draft.displayName)
  text('baseURL', draft.baseURL)
  if (fields.includes('api') && draft.api !== base.api && draft.api !== '') patch.api = draft.api
  if (fields.includes('models') && !same(base.models, draft.models)) patch.models = draft.models ?? null
  if (fields.includes('modelOverrides') && !same(base.overrides, draft.overrides)) patch.modelOverrides = draft.overrides ?? null
  if (fields.includes('retryPolicy') && !same(base.retry, draft.retry)) patch.retryPolicy = draft.retry ?? null
  return patch
}

// What a model edit would take from the Bots that run on it.
function impactOf(detail, draft, roster) {
  const served = detail.models?.served ?? []
  if (served.length === 0) return { switching: [], failed: [], local: [] }
  const after = new Set(modelRows(detail, draft).rows.map(row => row.id))
  const rows = served.map(model => ({ id: model.id, model: { ref: model.ref, name: model.name }, existing: true, returned: true, selected: after.has(model.id) }))
  for (const id of after) if (!served.some(model => model.id === id)) rows.push({ id, model: { id }, existing: false, returned: true, selected: true })
  // The key as this save leaves it: removed, newly typed, or as stored.
  const key = draft.key === null ? { configured: false } : typeof draft.key === 'string' && draft.key.trim() !== '' ? { configured: true } : detail.key
  return fallbacksFor({ id: detail.id, name: detail.name, key }, { rows }, roster)
}

function ProviderEditor({ kind, id, actions, roster }) {
  const creating = kind !== 'provider'
  const memoryKey = `${kind}:${id}`
  const [detail, setDetail] = useState(null)
  const [loadError, setLoadError] = useState('')
  const [base, setBase] = useState(null)
  const [draft, setDraftState] = useState(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [notice, setNotice] = useState('')
  const [confirmImpact, setConfirmImpact] = useState(false)
  const [confirmRemove, setConfirmRemove] = useState(false)
  const [epoch, setEpoch] = useState(0)
  const [connTest, setConnTest] = useState(null)
  const [modelTests, setModelTests] = useState({})
  const live = useRef(true)
  const busy = useRef(false)
  const loads = useRef(0)
  const page = useRef(null)
  const endpointInput = useRef(null)
  const testEpoch = useRef(0)
  const inFlightConn = useRef(false)
  const inFlightModels = useRef(new Set())
  const clearTests = () => {
    testEpoch.current += 1
    inFlightConn.current = false
    inFlightModels.current.clear()
    setConnTest(null)
    setModelTests({})
  }
  useEffect(() => { live.current = true; return () => { live.current = false } }, [])
  // The Saved notice leaves on its own; the next edit clears it sooner.
  useEffect(() => {
    if (!notice) return undefined
    const timer = setTimeout(() => setNotice(''), 1600)
    return () => clearTimeout(timer)
  }, [notice])

  const adopt = (next, keepDraft) => {
    const start = initialDraft(next, kind)
    const remembered = lruGet(drafts, memoryKey)
    setDetail(next)
    setBase(start)
    if (keepDraft && remembered && remembered.base === JSON.stringify(start)) setDraftState({ ...remembered.draft, key: '' })
    else { drafts.delete(memoryKey); setDraftState(start) }
  }
  // Only the newest read lands; an older one that answers late is dropped.
  const load = (keepDraft = true) => {
    const ticket = ++loads.current
    const current = () => live.current && ticket === loads.current
    return translated(actions.providerDetail(id, kind === 'custom' ? { custom: true } : undefined))
      .then((next) => {
        if (!current()) return
        if (kind === 'new' && next && !next.isNew) {
          actions.openSettings('models', `provider:${id}`)
          return
        }
        setLoadError('')
        adopt(next, keepDraft)
      }, (failure) => { if (current()) setLoadError(failure.message) })
  }
  useEffect(() => { void load(true) }, [])

  const setDraft = (patch) => {
    setSaveError('')
    setConfirmImpact(false)
    setNotice('')
    if ('key' in patch || 'baseURL' in patch || 'api' in patch) clearTests()
    setDraftState((current) => {
      const next = { ...current, ...patch }
      if (patch.api && patch.api !== current.api && detail?.baseURL?.byApi && Object.hasOwn(detail.baseURL.byApi, patch.api)) {
        const knownUrls = Object.values(detail.baseURL.byApi)
        if (current.baseURL.trim() === '' || knownUrls.includes(current.baseURL.trim())) {
          next.baseURL = detail.baseURL.byApi[patch.api]
        }
      }
      if (patch.api === GEMINI && current.api !== GEMINI) next.models = toGemini(next.models, geminiLevelsOf(detail))
      if (detail) {
        const { key: _key, ...kept } = next
        lruSet(drafts, memoryKey, { base: JSON.stringify(base), draft: kept }, MAX_PROVIDER_DRAFTS)
      }
      return next
    })
  }

  if (loadError) return h('div', { className: 'bt-pv-page' }, h('p', { className: 'bt-set-hint', 'data-error': '', role: 'alert' }, loadError))
  if (detail === null || draft === null) return h('div', { className: 'bt-pv-page' }, h(Skeleton, { rows: 4 }))

  const writable = detail.writable !== false
  const isChatGPT = detail.auth === 'chatgpt'
  const isXaiPlan = detail.auth === 'xai-plan'
  const isPlan = isChatGPT || isXaiPlan
  const isPresetNew = kind === 'new' && detail.preset === true
  const api = draft.api || detail.api?.value || ''
  const patch = patchOf(detail, base, draft)
  const keyChange = draft.key === null || (typeof draft.key === 'string' && draft.key.trim() !== '')
  const dirty = (creating && !isPlan) || Object.keys(patch).length > 0 || keyChange
  const impact = !creating && (patch.models !== undefined || patch.modelOverrides !== undefined) ? impactOf(detail, draft, roster) : { switching: [], failed: [], local: [] }
  const missing = []
  const typedKeyNow = typeof draft.key === 'string' && draft.key.trim() !== ''
  if (kind === 'custom') {
    if (draft.id.trim() === '') missing.push(t('Provider ID'))
    if (draft.baseURL.trim() === '') missing.push(t('Endpoint'))
    if ((draft.models ?? []).length === 0) missing.push(t('At least one model'))
  } else if (isPresetNew) {
    if (draft.baseURL.trim() === '') missing.push(t('Endpoint'))
    if (!typedKeyNow && !detail.key?.configured) {
      missing.push(t('API key'))
    }
  }
  const needsKey = api === GEMINI && (kind === 'custom' || patch.api === GEMINI) && !typedKeyNow && !(detail.key?.configured && draft.key !== null)
  if (needsKey && !missing.includes(t('API key'))) missing.push(t('API key'))
  const badId = kind === 'custom' && draft.id.trim() !== '' && !ROUTE_ID.test(draft.id.trim())
  const ready = missing.length === 0 && !badId && !saving

  const save = async () => {
    if (!ready || busy.current) return
    // A field showing a value it cannot take (letters in a number) holds the save.
    const bad = page.current?.querySelector?.('[aria-invalid="true"]')
    if (bad) { setSaveError(t('Fix the highlighted fields')); bad.focus?.(); return }
    if ((impact.switching.length > 0 || impact.failed.length > 0) && !confirmImpact) { setConfirmImpact(true); return }
    busy.current = true
    setSaving(true)
    setSaveError('')
    try {
      const typedKey = typeof draft.key === 'string' && draft.key.trim() !== '' ? draft.key.trim() : undefined
      if (kind === 'custom') {
        const provider = draft.id.trim()
        await translated(actions.addProvider({
          custom: true, provider, name: draft.displayName, baseURL: draft.baseURL, api: draft.api, key: typedKey ?? '', models: draft.models ?? [],
          ...(draft.retry ? { config: { retryPolicy: draft.retry } } : {}),
        }))
        drafts.delete(memoryKey)
        if (live.current) actions.openSettings('models', `provider:${provider}`)
        return
      }
      if (kind === 'new') {
        const config = detail.preset
          ? {
              displayName: draft.displayName.trim() || detail.displayName?.placeholder || detail.name,
              baseURL: draft.baseURL.trim(),
              api: draft.api,
              ...((draft.models ?? []).length > 0 ? { models: draft.models } : {}),
              ...(draft.retry ? { retryPolicy: draft.retry } : {}),
            }
          : {}
        if (!detail.preset) {
          if (patch.baseURL) config.baseURL = patch.baseURL
          if (patch.models) config.models = patch.models
          if (patch.modelOverrides) config.modelOverrides = patch.modelOverrides
          if (patch.retryPolicy) config.retryPolicy = patch.retryPolicy
        }
        await translated(actions.addProvider({ provider: id, key: typedKey ?? '', ...(Object.keys(config).length > 0 ? { config } : {}) }))
        drafts.delete(memoryKey)
        if (live.current) actions.openSettings('models', `provider:${id}`)
        return
      }
      const next = await translated(actions.saveProvider({
        provider: id, revision: detail.revision, patch,
        ...(draft.key === null ? { key: null } : typedKey !== undefined ? { key: typedKey } : {}),
      }))
      drafts.delete(memoryKey)
      if (!live.current) return
      adopt(next, false)
      setConfirmImpact(false)
      setNotice(t('Saved'))
      void actions.refreshModels?.()
    } catch (failure) {
      if (live.current) setSaveError(failure?.message ?? String(failure))
    } finally {
      busy.current = false
      if (live.current) setSaving(false)
    }
  }
  const discard = () => {
    drafts.delete(memoryKey)
    setDraftState(base)
    setEpoch(value => value + 1)
    setSaveError('')
    setConfirmImpact(false)
    clearTests()
  }
  const fields = detail.fields ?? []
  const customFields = kind === 'custom'
  const effectiveListable = customFields
    ? true
    : Boolean(detail.models?.listable) || (draft.baseURL.trim() !== '' && detail.family === 'pi-ai' && !isPlan)
  const probePayload = (extra = {}) => {
    const keyPayload = draft.key === null
      ? { key: null }
      : typeof draft.key === 'string' && draft.key.trim() !== ''
        ? { key: draft.key }
        : {}
    if (customFields) {
      return { baseURL: draft.baseURL, api: draft.api, key: typeof draft.key === 'string' ? draft.key : '', ...extra }
    }
    return {
      provider: id,
      ...(draft.baseURL.trim() !== '' ? { baseURL: draft.baseURL } : {}),
      ...(draft.api ? { api: draft.api } : {}),
      ...keyPayload,
      ...extra,
    }
  }
  const discover = () => translated(actions.providerModels(
    probePayload(!customFields && !detail.declared && effectiveListable ? { source: 'remote' } : {}),
  ))
  const discoverCatalog = () => translated(actions.providerModels({ provider: id, source: 'catalog' }))
  const canTest = typeof actions.testProvider === 'function'
  const dismissModelTest = (modelId) => {
    setModelTests((current) => {
      if (!Object.hasOwn(current, modelId)) return current
      const next = { ...current }
      delete next[modelId]
      return next
    })
  }
  const runTest = async (modelId, { asConnection = false } = {}) => {
    if (!canTest) return
    const targetModel = typeof modelId === 'string' ? modelId.trim() : ''
    const missingUrl = (customFields || (detail.declared && !detail.baseURL?.placeholder)) && draft.baseURL.trim() === ''
    if (missingUrl) {
      const err = { status: 'error', mode: targetModel ? 'model' : 'models', model: targetModel || undefined, message: t('Enter the endpoint first') }
      if (asConnection) setConnTest(err)
      if (targetModel) setModelTests(current => ({ ...current, [targetModel]: err }))
      endpointInput.current?.focus?.()
      return
    }
    if (asConnection && inFlightConn.current) return
    if (targetModel && inFlightModels.current.has(targetModel)) return
    const ticket = testEpoch.current
    if (asConnection) {
      inFlightConn.current = true
      setConnTest({ status: 'running', mode: targetModel ? 'model' : 'models', model: targetModel || undefined })
    }
    if (targetModel) {
      inFlightModels.current.add(targetModel)
      setModelTests(current => ({ ...current, [targetModel]: { status: 'running' } }))
    }
    try {
      const result = await translated(actions.testProvider(probePayload(targetModel ? { model: targetModel } : {})))
      if (!live.current || ticket !== testEpoch.current) return
      const entry = result?.ok
        ? {
            status: 'ok',
            mode: result.mode ?? (targetModel ? 'model' : 'models'),
            model: result.model ?? (targetModel || undefined),
            count: result.count,
            latencyMs: result.latencyMs,
          }
        : {
            status: 'error',
            mode: result?.mode ?? (targetModel ? 'model' : 'models'),
            model: result?.model ?? (targetModel || undefined),
            latencyMs: result?.latencyMs,
            statusCode: result?.status,
            code: result?.code,
            message: hostText(result?.error || t('Connection failed')),
          }
      if (asConnection) setConnTest(entry)
      if (targetModel) setModelTests(current => ({ ...current, [targetModel]: entry }))
    } catch (failure) {
      if (!live.current || ticket !== testEpoch.current) return
      const entry = {
        status: 'error',
        mode: targetModel ? 'model' : 'models',
        model: targetModel || undefined,
        message: failure?.message ?? String(failure),
      }
      if (asConnection) setConnTest(entry)
      if (targetModel) setModelTests(current => ({ ...current, [targetModel]: entry }))
    } finally {
      if (ticket === testEpoch.current) {
        if (asConnection) inFlightConn.current = false
        if (targetModel) inFlightModels.current.delete(targetModel)
      }
    }
  }
  const testConnection = () => {
    const firstModel = modelRows(detail, draft).rows[0]?.id ?? ''
    void runTest(firstModel, { asConnection: true })
  }
  const remove = () => {
    if (busy.current) return
    busy.current = true
    setSaving(true)
    void translated(actions.removeProvider(id))
      .then(() => { drafts.delete(memoryKey); if (live.current) actions.openSettings('models') })
      .catch((failure) => { if (live.current) { setSaveError(failure.message); setSaving(false); setConfirmRemove(false) } })
      .finally(() => { busy.current = false })
  }
  // ChatGPT and xAI plan sign-in report through `apply`; the page reads the provider again.
  const apply = promise => translated(promise).then(
    () => { void load(false); return true },
    (failure) => {
      if (creating && isPlan) throw failure
      setSaveError(failure.message)
      return false
    },
  )
  const showConnection = customFields || detail.key !== null || fields.includes('baseURL') || fields.includes('displayName') || fields.includes('api')
  const connLatency = connTest?.status === 'ok' ? formatLatency(connTest.latencyMs) : ''
  const connText = connTest?.status === 'ok'
    ? (connTest.mode === 'models'
        ? (connLatency
            ? t('Connected · {count} models · {latency}', { count: connTest.count ?? 0, latency: connLatency })
            : t('Connected · {count} models', { count: connTest.count ?? 0 }))
        : (connTest.model && connLatency
            ? t('Connected · {model} · {latency}', { model: connTest.model, latency: connLatency })
            : connLatency
              ? t('Connected · {latency}', { latency: connLatency })
              : t('Connected')))
    : (connTest?.status === 'error'
        ? (connTest.model ? `${connTest.model} · ${connTest.message}` : connTest.message)
        : '')

  const safeKeyUrl = typeof detail.keyUrl === 'string' && /^https:\/\//i.test(detail.keyUrl) ? detail.keyUrl : ''
  const keyField = !isPlan && (detail.key !== null || customFields) ? h(KeyField, {
    key: 'key',
    info: detail.key, env: detail.env ?? [], value: draft.key, disabled: !writable && !customFields, autoFocus: kind === 'new',
    removable: kind === 'provider',
    required: needsKey,
    onChange: value => setDraft({ key: value }),
    onEnter: () => { if (dirty) void save() },
  }) : null
  return h('div', { ref: page, className: 'bt-pv-page', 'data-tour': 'provider-page' },
    h(Hero, { detail, draft, kind, roster }),
    isChatGPT && actions.chatgpt && kind !== 'custom'
      ? h(ChatGPTSettings, { actions, apply, provider: !detail.isNew ? { ...detail, models: detail.models?.served ?? [] } : undefined }) : null,
    isXaiPlan && actions.xaiPlan && kind !== 'custom'
      ? h(XaiPlanSettings, { actions, apply, provider: !detail.isNew ? { ...detail, models: detail.models?.served ?? [] } : undefined }) : null,
    showConnection ? h('section', { className: 'bt-set-section' },
      h('div', { className: 'bt-la-sec-head' },
        h('h3', null, t('Connection')),
        canTest || safeKeyUrl !== '' ? h('div', { className: 'bt-pv-sec-actions' },
          safeKeyUrl !== '' ? h('a', {
            className: 'bt-pv-link bt-pv-key-url',
            href: safeKeyUrl,
            target: '_blank',
            rel: 'noopener noreferrer',
          }, t('Get API key'), h(ArrowUpRightIcon)) : null,
          canTest ? h('button', {
            type: 'button',
            className: 'bt-soft bt-soft-sm bt-with-icon',
            disabled: connTest?.status === 'running',
            'aria-busy': connTest?.status === 'running' || undefined,
            onClick: testConnection,
          },
          connTest?.status === 'running'
            ? h('span', { className: 'bt-pv-spin', 'data-on': '' }, h(SpinnerIcon))
            : h(BoltIcon),
          connTest?.status === 'running' ? t('Testing…') : t('Test')) : null) : null),
      h('div', { className: 'bt-set-card bt-pv-card bt-pv-fields' },
        customFields ? h(Field, { label: t('Provider ID'), error: badId ? t('Lowercase letters, digits and dashes, starting with a letter') : '' },
          h('input', { className: 'bt-input bt-pv-mono', value: draft.id, autoFocus: true, placeholder: 'my-gateway', spellCheck: false, autoComplete: 'off', 'aria-label': t('Provider ID'), 'aria-invalid': badId || undefined, onChange: event => setDraft({ id: event.target.value.toLowerCase() }) })) : null,
        isPresetNew ? keyField : null,
        customFields || fields.includes('displayName') ? h(Field, { label: t('Name') },
          h('input', { className: 'bt-input', value: draft.displayName, placeholder: customFields ? t('Optional') : detail.displayName?.placeholder, 'aria-label': t('Name'), disabled: !writable, onChange: event => setDraft({ displayName: event.target.value }) })) : null,
        customFields || isPresetNew ? null : keyField,
        customFields || fields.includes('baseURL') ? h(Field, { label: t('Endpoint'), hint: !draft.baseURL && !detail.baseURL?.placeholder && detail.baseURL?.env?.length ? t('Set by {names} in the environment', { names: detail.baseURL.env.join(', ') }) : '' },
          h('input', {
            ref: endpointInput,
            className: 'bt-input bt-pv-mono', value: draft.baseURL, spellCheck: false, autoComplete: 'off', 'aria-label': t('Endpoint'), disabled: !writable && !customFields,
            placeholder: customFields ? (ENDPOINT_HINTS[draft.api] ?? 'https://gateway.example/v1') : (detail.baseURL?.placeholder || t('Default')),
            onChange: event => setDraft({ baseURL: event.target.value }),
          })) : null,
        customFields || fields.includes('api') ? h(Field, { label: t('Protocol') },
          h(SelectMenu, {
            'aria-label': t('Protocol'), value: draft.api, disabled: !writable && !customFields,
            options: (detail.api?.choices ?? []).map(api => ({ value: api, label: PROTOCOL_NAMES[api] ?? api })),
            onChange: value => setDraft({ api: value }),
          })) : null,
        customFields ? keyField : null,
        connTest && connTest.status !== 'running' ? h('div', {
          className: 'bt-pv-conn-status',
          'data-state': connTest.status,
          role: connTest.status === 'error' ? 'alert' : 'status',
        },
        h('span', { className: 'bt-pv-conn-status-copy' },
          connTest.status === 'ok' ? h(CheckIcon) : null,
          connText),
        h('button', {
          type: 'button',
          className: 'bt-icon-btn bt-pv-err-close',
          'aria-label': t('Dismiss'),
          title: t('Dismiss'),
          onClick: () => setConnTest(null),
        }, h(CloseIcon))) : null)) : null,
    detail.family !== undefined ? (() => {
      const isGemini = customFields || fields.includes('api') ? api === GEMINI : detail.models?.levelsOnly === true
      return h(ModelsEditor, {
        key: `models-${epoch}`,
        detail: {
          ...detail,
          isCustom: customFields,
          models: {
            ...detail.models,
            listable: effectiveListable,
            levelsOnly: isGemini,
            reasoningLevels: isGemini ? (detail.models?.reasoningLevels ?? []).filter(level => geminiLevelsOf(detail).includes(level)) : detail.models?.reasoningLevels,
          },
        },
        draft, update: setDraft, disabled: !writable && !customFields, discover, discoverCatalog,
        onTestModel: canTest ? (modelId => { void runTest(modelId) }) : undefined,
        modelTests,
        onDismissTest: dismissModelTest,
        onNeedEndpoint: () => endpointInput.current?.focus?.(),
      })
    })() : null,
    detail.retry ? h('section', { className: 'bt-set-section' },
      h('h3', null, t('Advanced')),
      h('div', { className: 'bt-set-card bt-pv-card bt-pv-fields' },
        h(RetryEditor, { key: `retry-${epoch}`, retry: detail.retry, value: draft.retry, disabled: !writable && !customFields, onChange: value => setDraft({ retry: value }) }))) : null,
    detail.removable && !creating ? h('section', { className: 'bt-set-section bt-pv-danger-zone' },
      confirmRemove
        ? h(Dialog, { variant: 'inline', role: 'alertdialog', label: t('Remove provider'), className: 'bt-pv-confirm' },
            h('span', null, t('Remove {name}? Bots on its models need another model.', { name: detail.name })),
            h('div', { className: 'bt-pv-confirm-actions' },
              h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => setConfirmRemove(false) }, t('Keep')),
              h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-secret-danger', disabled: saving, onClick: remove }, t('Remove'))))
        : h('button', { type: 'button', className: 'bt-pv-link bt-pv-danger', disabled: saving, onClick: () => setConfirmRemove(true) }, h(TrashIcon), t('Remove provider'))) : null,
    h(SaveBar, {
      shown: !(creating && isPlan) && (dirty || notice !== '' || saveError !== ''), creating, saving, ready, notice, error: saveError, missing, impact, confirmImpact,
      onSave: () => { void save() }, onDiscard: creating ? () => { drafts.delete(memoryKey); actions.openSettings('models', 'add') } : discard,
    }))
}

function Hero({ detail, draft, kind, roster }) {
  const isPresetNew = kind === 'new' && detail.preset === true
  const name = kind === 'custom'
    ? (draft.displayName.trim() || draft.id.trim() || t('Custom API'))
    : isPresetNew
      ? (draft.displayName.trim() || providerLabel(detail.id, detail.name))
      : providerLabel(detail.id, detail.name)
  const served = detail.models?.served ?? []
  const count = kind === 'custom' || isPresetNew ? (draft.models ?? []).length : modelRows(detail, draft).rows.length
  const showCount = !((isPresetNew || (detail.isNew && (detail.auth === 'xai-plan' || detail.auth === 'chatgpt'))) && count === 0)
  const state = detail.auth === 'chatgpt' || detail.auth === 'xai-plan' || kind !== 'provider' ? null : keyState(detail.key)
  const bots = kind === 'provider' ? usersOf({ models: served }, roster) : []
  return h('div', { className: 'bt-pv-hero' },
    kind === 'custom'
      ? h('span', { className: 'bt-pv-logo bt-pv-logo-plus', 'data-size': 44, 'aria-hidden': true }, h(PlusIcon))
      : h(Logo, { id: detail.id, name: detail.name, model: served[0], size: 44 }),
    h('div', { className: 'bt-pv-hero-copy' },
      h('div', { className: 'bt-pv-hero-name' }, h('span', { className: 'bt-pv-hero-title' }, name), detail.sponsored ? h(SponsoredTag) : null),
      h('div', { className: 'bt-pv-hero-meta' },
        kind === 'custom' ? null : h('code', null, detail.id),
        showCount ? h('span', null, t('{count} models', { count })) : null,
        state ? h('span', { className: 'bt-pv-state', 'data-state': state[0] }, state[1]) : null,
        detail.error ? h('span', { 'data-error': '' }, detail.error) : null)),
    h(UsedBy, { bots, size: 24 }))
}

function Field({ label, hint = '', error = '', children }) {
  return h('div', { className: 'bt-pv-field' },
    h('span', { className: 'bt-pv-label' }, label),
    h('div', { className: 'bt-pv-control' }, children,
      error ? h('span', { className: 'bt-pv-hint', 'data-error': '' }, error) : hint ? h('span', { className: 'bt-pv-hint' }, hint) : null))
}

// The API key: blank keeps what is stored; typing replaces it; Remove stages its removal
// until Save. A stored key shows only the store's masked preview, never the key.
function KeyField({ info, env, value, disabled, autoFocus, required, removable = true, onChange, onEnter }) {
  const [shown, setShown] = useState(false)
  const outside = info !== null && info !== undefined && info.configured && !info.writable
  // A key DS Bot stored can be removed; one the environment supplies is only used, and
  // a typed key saves over it.
  const fromEnv = info?.configured === true && !outside && info.source !== undefined && info.source !== 'file'
  const saved = info?.configured === true && !outside && !fromEnv
  const removing = value === null
  const typed = typeof value === 'string' ? value : ''
  const detected = env.find(entry => entry.configured)
  const masked = !shown && typed !== ''
  const placeholder = outside ? (info.masked ?? t('Set outside DS Bot'))
    : removing ? t('Removed when you save')
      : saved ? (info.masked ?? '••••••••••••')
        : fromEnv ? t('Using {name}', { name: info.ref })
          : detected ? t('Using {name}', { name: detected.name })
          : t('Paste the API key')
  const hint = outside ? t('This key comes from outside DS Bot, such as an environment variable, and cannot be changed here.')
    : typed !== '' && saved ? t('Replaces the saved key when you save')
      : required && typed === '' ? t('This protocol needs an API key')
        : fromEnv && typed === '' ? t('Found {name} in the environment', { name: info.ref })
          : detected && !saved && typed === '' ? t('Found {name} in the environment', { name: detected.name })
          : ''
  return h(Field, { label: t('API key'), hint },
    h('div', { className: 'bt-pv-key', 'data-saved': saved && typed === '' && !removing ? '' : undefined, 'data-removing': removing || undefined },
      h(KeyIcon),
      h('input', {
        className: 'bt-secret-input bt-pv-key-input',
        type: masked && !MASK_BY_CSS ? 'password' : 'text',
        'data-masked': masked && MASK_BY_CSS ? '' : undefined,
        value: typed, placeholder, autoFocus, disabled: disabled || outside || removing,
        autoComplete: 'new-password', autoCorrect: 'off', autoCapitalize: 'off', spellCheck: false,
        'data-1p-ignore': '', 'data-lpignore': 'true', 'data-bwignore': '', 'data-form-type': 'other',
        'aria-label': t('API key'),
        onChange: (event) => { setShown(false); onChange(event.target.value) },
        onKeyDown: (event) => {
          if (event.key === 'Enter' && !event.nativeEvent?.isComposing) { event.preventDefault(); onEnter?.() }
          if ((event.key === 'Backspace' || event.key === 'Delete') && typed === '' && saved && removable) { event.preventDefault(); onChange(null) }
        },
        onCopy: (event) => { if (masked) event.preventDefault() },
        onCut: (event) => { if (masked) event.preventDefault() },
      }),
      typed !== '' ? h('button', { type: 'button', className: 'bt-icon-btn bt-pv-key-eye', 'aria-label': shown ? t('Hide key') : t('Show key'), title: shown ? t('Hide key') : t('Show key'), onClick: () => setShown(value => !value) }, shown ? h(HideIcon) : h(EyeIcon)) : null,
      saved && typed === '' && !removing ? h('span', { className: 'bt-pv-key-tag' }, h(CheckIcon), t('Saved')) : null,
      saved && removable && typed === '' && !removing && !disabled ? h('button', { type: 'button', className: 'bt-pv-link', onClick: () => onChange(null) }, t('Remove')) : null,
      removing ? h('button', { type: 'button', className: 'bt-pv-link', onClick: () => onChange('') }, t('Undo')) : null))
}

// The page's one save: it rises when something changed and says what saving would do.
function SaveBar({ shown, creating, saving, ready, notice, error, missing, impact, confirmImpact, onSave, onDiscard }) {
  const [present, setPresent] = useState(shown)
  // It sinks away before it leaves; without motion it leaves at once.
  useEffect(() => {
    if (shown) { setPresent(true); return undefined }
    if (reducedMotion()) { setPresent(false); return undefined }
    const timer = setTimeout(() => setPresent(false), 160)
    return () => clearTimeout(timer)
  }, [shown])
  const onlyNotice = notice !== '' && !error && !creating
  if (!present && !shown) return null
  const warnings = confirmImpact ? [
    ...impact.switching.map(bot => t('{name} will switch to {model} on its next turn.', { name: bot.name, model: bot.target.name ?? bot.target.ref })),
    ...impact.failed.map(bot => t('{name} has no model to fall back to; its next turn will fail.', { name: bot.name })),
  ] : []
  const message = error || (warnings.length > 0 ? warnings.join(' ') : '') || (missing.length > 0 ? t('Please enter: {fields}', { fields: missing.join(t(', ')) }) : '') || (onlyNotice ? notice : creating ? '' : t('Unsaved changes'))
  return h('div', { className: 'bt-pv-savebar', 'data-leaving': !shown ? '' : undefined, role: 'region', 'aria-label': t('Save changes') },
    h('span', { className: 'bt-pv-savebar-text', 'data-error': error || warnings.length > 0 ? '' : undefined, 'data-ok': onlyNotice ? '' : undefined, role: error ? 'alert' : 'status' },
      onlyNotice ? h(CheckIcon) : null, message),
    onlyNotice ? null : h('div', { className: 'bt-pv-savebar-actions' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: saving, onClick: onDiscard }, creating ? t('Cancel') : t('Discard')),
      h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: !ready, 'aria-busy': saving || undefined, onClick: onSave },
        saving ? t('Saving…') : creating ? t('Add provider') : warnings.length > 0 ? t('Save anyway') : t('Save'))))
}

export const PROVIDERS_CSS = `${PROVIDER_LOGO_CSS}
.bt-chatgpt .bt-set-hint{margin:0}
.bt-chatgpt [data-error]{color:var(--bt-danger)}
.bt-chatgpt button:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-provider-models{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
.bt-provider-models .bt-tag{max-width:220px}
.bt-pv-page .bt-chatgpt .bt-provider-models{display:none}
.bt-xai-plan-account{display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 8px;min-width:0;overflow-wrap:anywhere}
.bt-xai-plan-actions{flex-wrap:wrap;justify-content:flex-end}
.bt-xai-plan-sub{display:flex;flex-wrap:wrap;align-items:center;gap:8px 14px;padding:10px 16px;min-height:0}
.bt-xai-plan-sub .bt-connector-form-row{flex:1;min-width:0}
.bt-xai-plan-sub .bt-connector-form-row>:first-child{flex:1 1 160px;min-width:0}
.bt-xai-plan-sub .bt-set-hint{margin:0}
.bt-xai-plan-sub [data-error]{color:var(--bt-danger)}
.bt-pv-logo{flex:none;width:32px;height:32px;border-radius:8px;display:inline-flex;align-items:center;justify-content:center;background:var(--bt-hover);color:var(--bt-ink);font-size:13px;font-weight:600;line-height:1;box-shadow:inset 0 0 0 .5px var(--bt-line-2)}
.bt-pv-logo[data-size="36"]{width:36px;height:36px;border-radius:10px;font-size:14px}
.bt-pv-logo[data-size="44"]{width:44px;height:44px;border-radius:12px;font-size:17px}
.bt-pv-logo-plus{background:color-mix(in srgb,var(--bt-accent) 12%,transparent);color:var(--bt-accent)}
.bt-pv-list .bt-set-card{padding:0}
.bt-pv-row{width:100%;gap:12px;border:0;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer;transition:background .12s ease}
.bt-pv-row+.bt-pv-row{border-top:1px solid var(--bt-line)}
.bt-pv-row:hover{background:var(--bt-hover)}
.bt-pv-row:focus-visible{outline:2px solid var(--bt-accent);outline-offset:-2px}
.bt-pv-row .bt-set-copy{min-width:0;flex:1}
.bt-pv-row .bt-set-control{flex:none;display:flex;align-items:center;gap:10px}
.bt-pv-row-title{display:flex;align-items:center;gap:8px;min-width:0}
.bt-pv-row-name{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bt-pv-row-id{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;color:var(--bt-ink-3)}
.bt-pv-row .bt-set-hint[data-error]{color:var(--bt-danger)}
.bt-pv-chevron{display:inline-flex;color:var(--bt-ink-3);transition:translate ${SPRING_TAP.duration}ms ${SPRING_TAP.easing}}
.bt-pv-row:hover .bt-pv-chevron,.bt-pv-tile:hover .bt-pv-chevron{translate:2px 0}
.bt-pv-state{display:inline-flex;align-items:center;gap:6px;font-size:12px;line-height:16px;color:var(--bt-ink-2);white-space:nowrap}
.bt-pv-state::before{content:"";width:7px;height:7px;border-radius:50%;corner-shape:round;background:var(--bt-ink-3)}
.bt-pv-state[data-state=set]::before{background:var(--bt-green)}
.bt-pv-state[data-state=missing]{color:var(--bt-danger)}
.bt-pv-state[data-state=missing]::before{background:var(--bt-danger)}
.bt-pv-skeleton{display:flex;flex-direction:column;gap:2px;border:1px solid var(--bt-line);border-radius:12px;overflow:hidden}
.bt-pv-skeleton-row{display:flex;align-items:center;gap:12px;height:56px;padding:0 12px}
.bt-pv-skeleton-row+.bt-pv-skeleton-row{border-top:1px solid var(--bt-line)}
.bt-pv-skeleton-row span{display:block;height:10px;border-radius:4px;background:var(--bt-hover)}
.bt-pv-skeleton-row span:first-child{width:32px;height:32px;border-radius:8px}
.bt-pv-skeleton-row span:last-child{width:38%}
.bt-pv-page{display:flex;flex-direction:column;gap:20px;padding-bottom:4px;animation:bt-veil-in .22s ease-out backwards}
.bt-pv-page>.bt-set-section{margin:0}
.bt-pv-hero{display:flex;align-items:center;gap:14px;padding:4px 2px 0}
.bt-pv-hero-copy{flex:1;min-width:0;display:flex;flex-direction:column;gap:4px}
.bt-pv-hero-name{display:flex;align-items:center;gap:8px;min-width:0;font-size:17px;line-height:24px;font-weight:600;color:var(--bt-ink)}
.bt-pv-hero-title{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bt-pv-sponsored{flex:none;font-size:11px;font-weight:500;line-height:16px;padding:1px 6px;border-radius:4px}
.bt-pv-hero-meta{display:flex;align-items:center;flex-wrap:wrap;gap:4px 10px;font-size:12px;line-height:16px;color:var(--bt-ink-2)}
.bt-pv-hero-meta code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;color:var(--bt-ink-3)}
.bt-pv-hero-meta [data-error]{color:var(--bt-danger)}
.bt-pv-page .bt-la-sec-head>h3{display:flex;align-items:center;gap:6px}
.bt-pv-count{display:inline-flex;align-items:center;height:16px;padding:0 5px;border-radius:4px;background:var(--bt-tag-bg);color:var(--bt-tag-ink);font-size:11px;font-weight:500;font-variant-numeric:tabular-nums}
.bt-pv-page .bt-input::placeholder,.bt-pv-add-page input::placeholder{color:var(--bt-ink-3)}
.bt-pv-field>.bt-seg{justify-self:start}
.bt-pv-sec-actions{display:flex;align-items:center;gap:6px}
.bt-pv-card{padding:0}
.bt-pv-fields{display:flex;flex-direction:column}
.bt-pv-field{display:grid;grid-template-columns:132px minmax(0,1fr);align-items:center;gap:12px;padding:10px 14px;min-height:36px}
.bt-pv-fields>.bt-pv-field+.bt-pv-field,.bt-pv-retry-body>.bt-pv-field,.bt-pv-retry-body>.bt-pv-field+.bt-pv-field{border-top:1px solid var(--bt-line)}
.bt-pv-field-top{align-items:start}
.bt-pv-field-top>.bt-pv-label{padding-top:6px}
.bt-pv-label{font-size:13px;line-height:18px;color:var(--bt-ink)}
.bt-pv-control{display:flex;flex-direction:column;gap:6px;min-width:0}
.bt-pv-control>.bt-input{height:34px;width:100%;box-sizing:border-box}
.bt-pv-control>.bt-input[aria-invalid]{border-color:var(--bt-danger)}
.bt-pv-control .bt-sel{height:34px;width:100%}
.bt-pv-hint{font-size:12px;line-height:16px;color:var(--bt-ink-3)}
.bt-pv-hint[data-error]{color:var(--bt-danger)}
.bt-pv-key{display:flex;align-items:center;gap:8px;height:34px;box-sizing:border-box;padding:0 6px 0 11px;border:.5px solid var(--bt-line-2);border-radius:8px;background:var(--bt-card);transition:border-color .14s ease,box-shadow .14s ease;min-width:0}
.bt-pv-key:focus-within{border-color:var(--bt-accent);box-shadow:0 0 0 2px color-mix(in srgb,var(--bt-accent) 22%,transparent)}
.bt-pv-key>svg{flex:none;color:var(--bt-ink-3)}
.bt-pv-key-input{font-size:13px;line-height:18px}
.bt-pv-key[data-saved] .bt-pv-key-input::placeholder{color:var(--bt-ink-2);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;letter-spacing:.04em}
.bt-pv-key[data-removing] .bt-pv-key-input::placeholder{color:var(--bt-danger)}
.bt-pv-key-eye{flex:none;width:28px;height:28px}
.bt-pv-key-tag{flex:none;display:inline-flex;align-items:center;gap:3px;font-size:12px;color:var(--bt-green)}
.bt-pv-key-tag svg{width:13px;height:13px}
.bt-pv-link{display:inline-flex;align-items:center;gap:5px;flex:none;height:28px;padding:0 8px;border:0;border-radius:6px;background:none;color:var(--bt-ink-2);font:inherit;font-size:12px;cursor:pointer;transition:background .12s ease,color .12s ease}
.bt-pv-link:hover:not(:disabled){background:var(--bt-hover);color:var(--bt-ink)}
.bt-pv-link:disabled{opacity:.5;cursor:default}
.bt-pv-link:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
.bt-pv-link svg{width:14px;height:14px}
.bt-pv-key-url{color:var(--bt-accent);text-decoration:none}
.bt-pv-key-url:hover:not(:disabled){background:color-mix(in srgb,var(--bt-accent) 10%,transparent);color:var(--bt-accent)}
.bt-pv-key-url svg{width:13px;height:13px}
.bt-pv-danger{color:var(--bt-danger)}
.bt-pv-danger:hover:not(:disabled){color:var(--bt-danger);background:color-mix(in srgb,var(--bt-danger) 10%,transparent)}
.bt-pv-danger-zone{display:flex;align-items:flex-start}
.bt-pv-confirm{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;width:100%;box-sizing:border-box;padding:10px 12px 10px 14px;border-radius:12px;background:color-mix(in srgb,var(--bt-danger) 8%,transparent);font-size:13px;line-height:18px;color:var(--bt-ink);animation:bt-veil-in .22s ease-out backwards}
.bt-pv-confirm-actions{display:flex;gap:8px}
.bt-pv-savebar{position:sticky;bottom:12px;margin-top:28px;z-index:5;align-self:center;display:flex;align-items:center;gap:16px;min-height:44px;max-width:100%;box-sizing:border-box;padding:6px 6px 6px 16px;border-radius:999px;background:var(--bt-main);border:.5px solid var(--bt-line-2);box-shadow:0 10px 20px -3px rgba(0,0,0,.1),0 4px 6px -4px rgba(0,0,0,.1);animation:bt-pv-rise ${SPRING_TAP.duration}ms ${SPRING_TAP.easing} backwards}
.bt-pv-savebar[data-leaving]{animation:bt-pv-sink .16s ease-in forwards;pointer-events:none}
.bt-pv-savebar-text:empty{display:none}
.bt-pv-savebar:has(.bt-pv-savebar-text:empty){padding-left:6px}
.bt-pv-savebar-text{display:inline-flex;align-items:center;gap:6px;min-width:0;font-size:13px;line-height:18px;color:var(--bt-ink-2)}
.bt-pv-savebar-text[data-error]{color:var(--bt-danger)}
.bt-pv-savebar-text[data-ok]{color:var(--bt-ink)}
.bt-pv-savebar-text[data-ok] svg{color:var(--bt-green)}
.bt-pv-savebar:has([data-ok]){padding-right:16px}
.bt-pv-savebar-actions{display:flex;gap:6px;flex:none}
@keyframes bt-pv-rise{from{opacity:0;translate:0 12px;scale:.96}}
@keyframes bt-pv-sink{to{opacity:0;translate:0 8px;scale:.98}}
.bt-pv-add-page{display:flex;flex-direction:column;gap:14px;animation:bt-veil-in .22s ease-out backwards}
.bt-pv-search.bt-pv-search-lg{flex:none;height:38px;min-height:38px;padding:0 12px;border-radius:10px}
.bt-pv-search.bt-pv-search-lg input{font-size:14px}
.bt-pv-filters{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.bt-pv-filter-seg button{min-height:28px;padding:0 10px;font-size:12px;line-height:28px}
.bt-pv-tile{display:flex;align-items:center;gap:12px;min-width:0;min-height:62px;box-sizing:border-box;padding:12px;border:1px solid var(--bt-line);border-radius:12px;background:var(--bt-card);color:inherit;font:inherit;text-align:left;cursor:pointer;transition:background .12s ease,border-color .12s ease,box-shadow .12s ease,translate ${SPRING_SHAPE.duration}ms ${SPRING_SHAPE.easing}}
.bt-pv-tile:hover{border-color:var(--bt-line-2);box-shadow:0 2px 8px -1px rgba(0,0,0,.06),0 1px 2px rgba(0,0,0,.04);translate:0 -1px}
.bt-pv-tile:active{translate:0 0}
.bt-pv-tile:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-pv-tile-custom{padding:14px}
.bt-pv-tile-copy{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.bt-pv-tile-head{flex:1;min-width:0;display:flex;flex-wrap:wrap;align-items:center;gap:3px 6px}
.bt-pv-tile-name{font-size:13px;line-height:18px;color:var(--bt-ink);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;max-width:100%}
.bt-pv-tile-custom .bt-pv-tile-name{font-size:14px;font-weight:500}
.bt-pv-tile-sub{font-size:12px;line-height:16px;color:var(--bt-ink-3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;max-width:100%}
.bt-pv-add-group{display:flex;flex-direction:column;gap:8px}
.bt-pv-add-heading{margin:2px 0 0;font-size:12px;line-height:16px;font-weight:600;color:var(--bt-ink-2)}
.bt-pv-grid-tiles{display:grid;grid-template-columns:repeat(auto-fill,minmax(196px,1fr));gap:8px}
.bt-pv-grid-popular{grid-template-columns:repeat(auto-fill,minmax(200px,1fr))}
${MODEL_EDITOR_CSS}
${RETRY_EDITOR_CSS}
@container (max-width:520px){.bt-pv-field{grid-template-columns:minmax(0,1fr);gap:6px}.bt-pv-field-top>.bt-pv-label{padding-top:0}.bt-pv-row .bt-used-by{display:none}}
@container (max-width:440px){.bt-pv-row .bt-pv-state-text{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}}
@media (max-width:768px){.bt-pv-field{grid-template-columns:minmax(0,1fr);gap:6px}.bt-pv-field-top>.bt-pv-label{padding-top:0}.bt-pv-row .bt-used-by{display:none}.bt-pv-savebar{border-radius:16px}}
@media (prefers-reduced-motion:reduce){.bt-pv-page,.bt-pv-add-page,.bt-pv-confirm{animation:none}.bt-pv-savebar,.bt-pv-savebar[data-leaving]{animation:none}.bt-pv-tile,.bt-pv-chevron{transition:none}}
`
