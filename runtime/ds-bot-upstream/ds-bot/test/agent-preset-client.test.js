import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createPayload } from '../src/client/bot-draft.js'
import { createReader, defaultPreset, normalizeDefault, normalizePresets, presetHint, presetRows, presetState, presetUpdate } from '../src/client/agent-preset.js'
import { DICTIONARY, ensureLocale, hostText, installLocale, t } from '../src/client/i18n.js'

await ensureLocale('zh')

// The Agent preset of a Bot: the directory the profile serves, the choice a Bot
// keeps, and what the picker and the Bot's hint say about it.

const directory = [
  { id: 'standard', name: 'Standard', description: 'The standard harness' },
  { id: 'ptc', name: 'PTC', broken: 'failed to start' },
  { id: 'writer', name: 'Writer' },
]

test('the profile directory is the only source of presets', () => {
  assert.deepEqual(normalizePresets({ presets: directory }), [
    { id: 'standard', name: 'Standard', description: 'The standard harness', broken: undefined },
    { id: 'ptc', name: 'PTC', description: undefined, broken: 'failed to start' },
    { id: 'writer', name: 'Writer', description: undefined, broken: undefined },
  ])
  // A bare list is accepted too, and an entry without an id is not a preset.
  assert.deepEqual(normalizePresets([{ id: 'x' }]), [{ id: 'x', name: undefined, description: undefined, broken: undefined }])
  assert.deepEqual(normalizePresets({ presets: [{ name: 'No id' }, null, { id: '' }] }), [])
  assert.deepEqual(normalizePresets(null), [])
  assert.deepEqual(normalizePresets({ presets: 'no' }), [])
})

test('the picker offers the default first and every preset the profile serves', () => {
  const rows = presetRows(null, directory)
  assert.deepEqual(rows.map(row => row.id), [null, 'standard', 'ptc', 'writer'])
  assert.equal(rows[0].name, 'DS Bot default (Standard)')
  assert.equal(rows[0].disabled, false)
  // The directory names the presets; nothing else is offered.
  assert.deepEqual(rows.slice(1).map(row => row.name), ['Standard', 'PTC', 'Writer'])
})

test('a broken preset stays in the list, disabled, with its reason', () => {
  const rows = presetRows(null, directory)
  const ptc = rows.find(row => row.id === 'ptc')
  assert.equal(ptc.disabled, true)
  assert.equal(ptc.description, 'failed to start')
  assert.equal(ptc.broken, 'failed to start')
  // A broken preset with no reason still says that it cannot start.
  const rows2 = presetRows(null, [{ id: 'ptc', name: 'PTC', broken: true }])
  assert.equal(rows2[1].disabled, true)
  assert.equal(rows2[1].description, 'This preset cannot start.')
})

test('the default uses dsBotDefault metadata and handles fallback, error, null effective, and older hosts', () => {
  // Normal success: Standard is usable (even when OPS (PTC) is DSH's new-task default).
  const normal = {
    id: 'standard', name: 'Standard',
    effective: { id: 'standard', name: 'Standard', usable: true },
  }
  assert.deepEqual(defaultPreset([{ id: 'standard', name: 'Standard' }, { id: 'ops-ptc', name: 'OPS (PTC)' }], normal), {
    name: 'DS Bot default (Standard)', description: 'The standard agent preset', fallback: false, error: false,
  })
  // Fallback: Standard cannot start, effective is a different usable preset.
  const fallback = {
    id: 'standard', name: 'Standard',
    effective: { id: 'ops-ptc', name: 'OPS (PTC)', usable: true },
    fallbackReason: 'Missing service',
  }
  const fallbackCatalog = [{ id: 'standard', name: 'Standard', broken: 'Missing service' }, { id: 'ops-ptc', name: 'OPS (PTC)' }]
  assert.deepEqual(defaultPreset(fallbackCatalog, fallback), {
    name: 'DS Bot default (Standard)',
    description: 'Using OPS (PTC) because Standard is unavailable (Missing service).',
    fallback: true,
    error: false,
  })
  // Fallback without fallbackReason still names the effective preset.
  assert.deepEqual(defaultPreset(fallbackCatalog, { ...fallback, fallbackReason: undefined }), {
    name: 'DS Bot default (Standard)',
    description: 'Using OPS (PTC) because Standard is unavailable.',
    fallback: true,
    error: false,
  })
  // Do not select the fallback's own row when the Bot is on default; explicit picks stay explicit.
  assert.equal(presetState(undefined, fallbackCatalog, fallback).id, null)
  assert.equal(presetState('ops-ptc', fallbackCatalog, fallback).id, 'ops-ptc')
  assert.equal(presetState('standard', fallbackCatalog, fallback).id, 'standard')
  assert.equal(presetRows(undefined, fallbackCatalog, fallback)[0].id, null)
  assert.equal(presetRows(undefined, fallbackCatalog, fallback)[0].name, 'DS Bot default (Standard)')
  assert.equal(presetRows(undefined, fallbackCatalog, fallback)[0].description, 'Using OPS (PTC) because Standard is unavailable (Missing service).')

  // Unusable effective fallback: show context-neutral error (no "in its settings" in Create Bot) and never claim the Bot uses it.
  const unusable = {
    id: 'standard', name: 'Standard',
    effective: {
      id: 'research', name: 'Research', usable: false,
      problem: 'The default agent preset "research" cannot be used for a Bot: DS Bot needs the Bot\'s own prompt, which this preset replaces. Choose a preset for the Bot in its settings.',
    },
    fallbackReason: 'Standard is not available in this DeepSeek Harness',
  }
  assert.deepEqual(defaultPreset([{ id: 'research', name: 'Research' }], unusable), {
    name: 'DS Bot default (Standard)',
    description: 'The default agent preset (Research) cannot be used for a Bot (DS Bot needs the Bot\'s own prompt, which this preset replaces). Pick another one.',
    fallback: false,
    error: true,
  })
  assert.equal(presetState(undefined, [{ id: 'research', name: 'Research' }], unusable).error, true)
  assert.equal(presetRows(undefined, [{ id: 'research', name: 'Research' }], unusable)[0].error, true)

  // effective === null: host cannot verify/name a preset; don't guess a name, show fallbackReason.
  const unknown = {
    id: 'standard', name: 'Standard',
    effective: null,
    fallbackReason: 'Standard is not available in this DeepSeek Harness',
  }
  assert.deepEqual(defaultPreset([], unknown), {
    name: 'DS Bot default (Standard)',
    description: 'Standard is unavailable (Standard is not available in this DeepSeek Harness); DeepSeek Harness will choose the preset.',
    fallback: true,
    error: false,
  })
  assert.deepEqual(defaultPreset([], { ...unknown, fallbackReason: undefined }), {
    name: 'DS Bot default (Standard)',
    description: 'Standard is unavailable; DeepSeek Harness will choose the preset.',
    fallback: true,
    error: false,
  })

  // Older host without dsBotDefault: Standard usable vs missing/broken (keep dev's generic copy; never claim DSH will choose).
  assert.deepEqual(defaultPreset([{ id: 'standard', name: 'Standard' }]), {
    name: 'DS Bot default (Standard)', description: 'The standard agent preset', fallback: false, error: false,
  })
  assert.deepEqual(defaultPreset([{ id: 'ptc', name: 'PTC' }]), {
    name: 'Default (DSH default)', description: 'The default for new tasks in DeepSeek Harness.', fallback: false, error: false,
  })
  assert.deepEqual(defaultPreset([{ id: 'standard', name: 'Standard', broken: 'failed to start' }]), {
    name: 'Default (DSH default)', description: 'The default for new tasks in DeepSeek Harness.', fallback: false, error: false,
  })

  // A directory that has not loaded yet promises neither.
  assert.deepEqual(defaultPreset(null), { name: 'Default', description: undefined, fallback: false, error: false })
  assert.equal(presetState(undefined, null).name, 'Default')
  assert.equal(presetState(undefined, []).name, 'Default (DSH default)')
  assert.equal(normalizeDefault(undefined), null)
})

test('the default stays a choice, so a Bot can go back to the old behaviour', () => {
  const rows = presetRows('ptc', directory)
  const fallback = rows.find(row => row.id === null)
  assert.equal(fallback.disabled, false)
  assert.equal(fallback.name, 'DS Bot default (Standard)')
})

test('a saved preset the profile no longer serves is shown as missing, not replaced', () => {
  const state = presetState('gone', directory)
  assert.equal(state.missing, true)
  assert.equal(state.id, 'gone')
  const rows = presetRows('gone', directory)
  assert.deepEqual(rows.map(row => row.id), [null, 'standard', 'ptc', 'writer', 'gone'])
  const missing = rows.at(-1)
  assert.equal(missing.missing, true)
  assert.equal(missing.disabled, true)
  assert.equal(missing.name, 'Missing preset')
  // The saved id stays visible, so the user knows which preset is gone.
  assert.equal(missing.description, 'gone')
})

test('a directory that has not loaded yet is not called missing', () => {
  const state = presetState('gone', null)
  assert.equal(state.missing, false)
  assert.equal(state.pending, true)
  assert.equal(state.name, 'gone')
})

test('a Bot without a saved preset runs on the default', () => {
  assert.deepEqual(presetState(undefined, directory), {
    id: null, name: 'DS Bot default (Standard)', description: 'The standard agent preset', missing: false, broken: undefined, pending: false, error: false,
  })
  assert.equal(presetState('', directory).id, null)
})

test('the Bot hint follows the directory it is given', () => {
  const served = [{ id: 'standard', name: 'Standard' }]
  assert.equal(presetHint({ agentPreset: 'ptc' }, served, ''), 'This preset is not in the profile anymore. Pick another one.')
  assert.equal(presetHint({ agentPreset: 'ptc' }, null, ''), 'Loading…')
  assert.equal(presetHint({ agentPreset: 'ptc' }, null, 'Could not reach DSH.'), 'The preset list could not be loaded.')
  assert.equal(presetHint({ agentPreset: 'ptc' }, [{ id: 'ptc', name: 'PTC', broken: 'failed to start' }], ''),
    'This preset cannot start (failed to start). Pick another one.')
  assert.equal(presetHint({}, served, ''), 'The standard agent preset')
  assert.equal(presetHint({}, [{ id: 'ptc', name: 'PTC' }], ''), 'The default for new tasks in DeepSeek Harness.')
  assert.equal(presetHint({}, [{ id: 'standard', name: 'Standard', broken: 'Missing service' }, { id: 'ops-ptc', name: 'OPS (PTC)' }], '', {
    id: 'standard', name: 'Standard', effective: { id: 'ops-ptc', name: 'OPS (PTC)', usable: true }, fallbackReason: 'Missing service',
  }), 'Using OPS (PTC) because Standard is unavailable (Missing service).')
  assert.equal(presetHint({ agentPreset: 'ptc' }, [{ id: 'ptc', name: 'PTC' }], ''), 'Applies from the next conversation segment.')
})

test('a create sends only the preset the user picked', () => {
  const look = { shape: 'star', color: 'blue' }
  assert.equal('agentPreset' in createPayload({ name: 'A', look }), false)
  assert.equal('agentPreset' in createPayload({ name: 'A', look, agentPreset: null }), false)
  assert.equal(createPayload({ name: 'A', look, agentPreset: 'ptc' }).agentPreset, 'ptc')
  const grouped = createPayload({ name: 'A', look, agentPreset: 'ptc', sectionId: 'research', ownLook: true })
  assert.equal(grouped.agentPreset, 'ptc')
  assert.equal(grouped.sectionId, 'research')
})

test('an update clears the choice with null and sends nothing when it did not change', () => {
  assert.equal(presetUpdate(null, undefined), undefined)
  assert.equal(presetUpdate(null, 'ptc'), null)
  assert.equal(presetUpdate('ptc', 'ptc'), undefined)
  assert.equal(presetUpdate('ptc', undefined), 'ptc')
  assert.equal(presetUpdate('', 'ptc'), null)
})

test('an older answer never overwrites a newer one and reader keeps dsBotDefault metadata', async () => {
  const pending = []
  const reader = createReader(() => new Promise(resolve => pending.push(resolve)))
  const first = reader()
  const second = reader()
  // The newer answer lands first, and it is the one that counts.
  const dsBotDefault = {
    id: 'standard', name: 'Standard',
    effective: { id: 'ptc', name: 'PTC', usable: true },
    fallbackReason: 'Missing service',
  }
  pending[1]({ presets: [{ id: 'ptc', name: 'PTC' }], dsBotDefault })
  assert.deepEqual(await second, {
    presets: [{ id: 'ptc', name: 'PTC', description: undefined, broken: undefined }],
    dsBotDefault: { ...dsBotDefault, effective: { ...dsBotDefault.effective, problem: undefined } },
    error: '',
  })
  // The older one lands afterwards and is dropped.
  pending[0]({ presets: [{ id: 'standard', name: 'Standard' }] })
  assert.equal(await first, undefined)
})

test('a reader that fails brings the failure, not an empty directory', async () => {
  const reader = createReader(async () => { throw new Error('Could not reach DSH.') })
  assert.deepEqual(await reader(), { presets: null, dsBotDefault: null, error: 'Could not reach DSH.' })
})

test('the copy for the Agent preset picker is translated', () => {
  for (const key of [
    'Agent preset',
    'Agent preset: {preset}',
    'Default',
    'DS Bot default ({name})',
    'The standard agent preset',
    'Using {name} because Standard is unavailable.',
    'Using {name} because Standard is unavailable ({reason}).',
    'Standard is unavailable; DeepSeek Harness will choose the preset.',
    'Standard is unavailable ({reason}); DeepSeek Harness will choose the preset.',
    'The default agent preset cannot be used for a Bot. Pick another one.',
    'The default agent preset ({name}) cannot be used for a Bot ({reason}). Pick another one.',
    'Standard is not available in this DeepSeek Harness',
    'Missing preset',
    'This preset cannot start.',
    'This preset cannot start ({reason}). Pick another one.',
    'This preset is not in the profile anymore. Pick another one.',
    'The preset list could not be loaded.',
    'Applies from the next conversation segment.',
    'The Bot runs on the default agent preset.',
    'The Bot runs on the {name} agent preset.',
  ]) assert.ok(Object.hasOwn(DICTIONARY.zh, key), key)
})

test('the host errors about a preset are translated where the interface shows them', () => {
  const dicts = new Map()
  const locale = {
    register: (ns, name, dict) => { dicts.set(`${ns}:${name}`, dict); return () => dicts.delete(`${ns}:${name}`) },
    bind: ns => (key, params) => {
      const text = dicts.get(`${ns}:zh`)?.[key] ?? key
      return params ? text.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match)) : text
    },
    getLocale: () => ({ active: 'zh' }),
  }
  const off = installLocale(locale)
  try {
    assert.equal(t('DS Bot default ({name})', { name: t('Standard') }), 'DS Bot 默认（标准）')
    assert.equal(t('Using {name} because Standard is unavailable ({reason}).', { name: 'OPS (PTC)', reason: 'Missing service' }),
      '标准预设不可用（Missing service），当前改用 OPS (PTC)。')
    assert.equal(t('The preset list could not be loaded.'), '无法加载预设列表。')
    assert.equal(hostText('Standard is not available in this DeepSeek Harness'), '当前 DeepSeek Harness 中没有标准预设')
    // Unusable fallback translates both the wrapper and the embedded host reason, with no settings-only wording.
    const zhUnusable = defaultPreset([{ id: 'research', name: 'Research' }], {
      id: 'standard', name: 'Standard',
      effective: {
        id: 'research', name: 'Research', usable: false,
        problem: 'The default agent preset "research" cannot be used for a Bot: DS Bot needs the Bot\'s own prompt, which this preset replaces. Choose a preset for the Bot in its settings.',
      },
    })
    assert.equal(zhUnusable.description, '默认 Agent 预设（Research）不能用于 Bot（这个预设会覆盖 Bot 的身份和指令，无法用于 Bot）。请换一个。')
    assert.doesNotMatch(zhUnusable.description, /DS Bot needs|settings|设置/)
    assert.equal(hostText('The agent preset "gone" is not available in this DeepSeek Harness. Pick another preset in the Bot\'s settings.'),
      '这个 Agent 预设「gone」在当前 DeepSeek Harness 中不可用。请在 Bot 设置里换一个预设。')
    assert.equal(hostText('The agent preset "ptc" cannot run: failed to start. Pick another preset in the Bot\'s settings.'),
      '这个 Agent 预设「ptc」无法运行：failed to start。请在 Bot 设置里换一个预设。')
  } finally {
    off()
  }
})

test('built-in presets use the host locale at render time and keep custom names intact', async () => {
  let language = 'zh'
  const host = {
    zh: { presetStandardName: '标准模式', presetPtcName: 'PTC 模式', presetMinimalName: '极简模式', presetCordisName: '创造模式', presetStandardDescription: '宿主提供的标准模式说明' },
    en: { presetStandardName: 'Standard mode', presetStandardDescription: 'Host standard description' },
  }
  const own = new Map()
  const off = installLocale({
    register: (namespace, lang, dict) => { own.set(`${namespace}:${lang}`, dict); return () => own.delete(`${namespace}:${lang}`) },
    bind: namespace => (key, params) => {
      const value = (namespace === 'settings.agentPreset' ? host[language]?.[key] : own.get(`${namespace}:${language}`)?.[key]) ?? key
      return params ? value.replace(/\{(\w+)\}/g, (match, name) => params[name] ?? match) : value
    },
    getLocale: () => ({ active: language }),
  })
  try {
    const read = createReader(async () => ({ presets: ['standard', 'ptc', 'minimal', 'cordis'].map(id => ({ id })) }))
    const { presets } = await read()
    assert.deepEqual(presetRows(null, presets).slice(1).map(row => row.name), ['标准模式', 'PTC 模式', '极简模式', '创造模式'])
    assert.equal(presetState('standard', presets).description, '宿主提供的标准模式说明')
    const custom = [{ id: 'standard', name: 'My standard', description: 'My description' }]
    assert.equal(presetState('standard', custom).name, 'My standard')
    assert.equal(presetState('standard', custom).description, 'My description')
    const broken = [{ id: 'minimal', broken: 'DS Bot needs the Bot\'s own prompt, which this preset replaces' }]
    assert.equal(presetRows('minimal', broken)[1].description, '这个预设会覆盖 Bot 的身份和指令，无法用于 Bot。')
    assert.doesNotMatch(presetHint({ agentPreset: 'minimal' }, broken, ''), /DS Bot needs/)
    language = 'en'
    assert.equal(presetState('standard', presets).name, 'Standard mode')
    assert.equal(presetState('standard', presets).description, 'Host standard description')
    assert.equal(presetState('unknown', [{ id: 'unknown' }]).name, 'unknown')
  } finally {
    off()
  }
})
