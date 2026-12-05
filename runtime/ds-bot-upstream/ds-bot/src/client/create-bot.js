import { createElement as h, useRef, useState } from 'react'
import { BotMark } from './mark.js'
import { CharacterGrid } from './bot-settings.js'
import { AvatarLibraryPanel, avatarImage } from './avatar-library.js'
import { DEFAULT_SHAPES, DEFAULT_COLORS } from './characters.js'
import { ChevronLeftIcon, CloseIcon } from './icons.js'
import { useCloseLayer, useEscape } from './overlay-hooks.js'
import { createPayload, freshBotName, startModel } from './bot-draft.js'
import { AgentPresetMenu, useAgentPresets } from './agent-preset-menu.js'
import { defaultPreset, presetState } from './agent-preset.js'
import { ModelMenu, useAgentModels } from './model-menu.js'
import { CliList, ReadingModels, RunModeSwitch, useLocalAgents } from './agent-cards.js'
import { agentAvatar, modelsFor, routeOf } from './agent-routes.js'
import { hostText, t } from './i18n.js'
import { nameProblem } from '../shared/mentions.js'

const pick = list => list[Math.floor(Math.random() * list.length)]
const randomLook = (avoid = {}) => {
  const shapes = DEFAULT_SHAPES.filter(shape => shape !== avoid.shape)
  const colors = DEFAULT_COLORS.filter(color => color !== avoid.color)
  return { shape: pick(shapes), color: pick(colors) }
}

// The new-Bot form: what it runs on, then look, name and model. Nothing exists until Create.
// `inline` drops the pane's header for a form shown inside Settings.
export function CreateBot({ roster, actions, start, brief = '', onBack, canGoBack, onCreated, inline = false }) {
  const [look, setLook] = useState(() => randomLook())
  const [image, setImage] = useState(null)
  const [library, setLibrary] = useState(false)
  const [name, setName] = useState(start?.name ?? '')
  const [mode, setMode] = useState('model')
  const [model, setModel] = useState(() => startModel(roster))
  const [agentModel, setAgentModel] = useState('')
  const [ownLook, setOwnLook] = useState(false)
  const [effort, setEffort] = useState(undefined)
  const [agentEffort, setAgentEffort] = useState(undefined)
  const [pickedPreset, setPickedPreset] = useState(undefined)
  const { presets, dsBotDefault, error: presetError, refresh: refreshPresets } = useAgentPresets(actions)
  const inheritedPreset = presetState(roster.prefs?.defaultBotPreset, presets, dsBotDefault)
  const usableInheritedPreset = !inheritedPreset.pending && !inheritedPreset.missing && inheritedPreset.broken === undefined
  const agentPreset = pickedPreset === undefined ? (usableInheritedPreset ? inheritedPreset.id : null) : pickedPreset
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const fileRef = useRef(null)
  const dialogRef = useRef(null)
  const portalRef = inline ? undefined : dialogRef
  const localAgents = useLocalAgents(mode === 'local')
  const [reading, readModels] = useAgentModels(actions)
  const [role, setRole] = useState('')
  const [instructions, setInstructions] = useState('')
  const local = mode === 'local'
  const chosen = local ? agentModel : model
  const chosenEffort = local ? agentEffort : effort
  useEscape(onBack)
  useCloseLayer(onBack)
  const fallbackName = freshBotName(roster, t('New Bot'))
  const finalName = name.trim() || fallbackName
  const clash = roster.bots.some(bot => bot.name.toLowerCase() === finalName.toLowerCase())
  const problem = nameProblem(finalName)
  const blocked = busy || clash || Boolean(problem) || (local && chosen === '')
  const create = async () => {
    if (blocked) return
    setError('')
    setBusy(true)
    try {
      const bot = await actions.createBot(createPayload({ name: finalName, look, image, model: chosen, effort: chosenEffort, brief, role: inline ? role : undefined, instructions: inline ? instructions : undefined, agentPreset: local ? undefined : pickedPreset, ownLook, sectionId: start?.sectionId }))
      onCreated(bot)
    } catch (failure) {
      setError(failure?.message ?? String(failure))
      setBusy(false)
    }
  }
  const createOnEnter = (event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); void create() } }
  const upload = (file) => {
    if (!file) return
    setError('')
    avatarImage(file).then(setImage, failure => setError(failure?.message ?? String(failure)))
  }
  const pickAgent = (agent) => {
    const next = `${agent.route}/default`
    if (next !== agentModel) {
      setAgentModel(next)
      setAgentEffort(undefined)
    }
    readModels(agent.route)
  }
  const defaultInfo = defaultPreset(presets, dsBotDefault)
  const createPresetError = Boolean(presetError) || (agentPreset === null && defaultInfo.error)
  const createPresetNote = presetError
    ? t('The preset list could not be loaded.')
    : pickedPreset === undefined && inheritedPreset.pending
      ? t('Loading…')
      : agentPreset
        ? t('The Bot runs on the {name} agent preset.', { name: presetState(agentPreset, presets, dsBotDefault).name })
        : (defaultInfo.fallback || defaultInfo.error)
          ? defaultInfo.description
          : t('The Bot runs on the default agent preset.')
  const worn = local && chosen !== '' && !ownLook ? agentAvatar(routeOf(chosen))?.image : undefined
  const previewLook = image ? { ...look, image } : worn ? { ...look, image: worn } : look
  const card = h('div', { className: 'bt-create-card' },
    h(RunModeSwitch, { mode, setMode }),
    h('div', { className: 'bt-create-preview' },
      // The key remounts the mark, so every new pick plays the pop.
      h('span', { key: `${look.shape}:${look.color}:${previewLook.image ? 'photo' : ''}`, className: 'bt-create-pop' },
        h(BotMark, { look: previewLook, bot: { id: 'new-bot' }, size: 88, live: true, gaze: true, pokeable: true })),
      h('span', { className: 'bt-create-name' }, finalName)),
    h('div', { className: 'bt-create-step' }, t('Look')),
    h('div', { className: 'bt-create-looks' },
      h(CharacterGrid, {
        look, hasPhoto: Boolean(image),
        onShape: (shape) => { setImage(null); setOwnLook(true); setLook(current => ({ ...current, shape })) },
        onColor: (color) => { setImage(null); setOwnLook(true); setLook(current => ({ ...current, color })) },
      }),
      h('div', { className: 'bt-actions bt-create-lookbar' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => { setImage(null); setOwnLook(true); setLook(current => randomLook(current)) } }, t('Shuffle')),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => fileRef.current?.click() }, image ? t('Replace photo') : t('Upload photo')),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', 'aria-expanded': library, onClick: () => setLibrary(value => !value) }, t('Library')),
        image ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => setImage(null) }, t('Remove photo')) : null,
        h('input', { ref: fileRef, type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif', hidden: true, onChange: (event) => { const file = event.target.files?.[0]; event.target.value = ''; upload(file) } }))),
    // The library is a block of its own under the look, not a part of the button row.
    library ? h(AvatarLibraryPanel, { actions, onPick: entry => { setImage(entry.image); setLibrary(false) } }) : null,
    h('label', { className: 'bt-field' },
      h('span', { className: 'bt-field-label' }, t('Name')),
      h('input', {
        className: 'bt-input', autoFocus: !inline, value: name, placeholder: fallbackName, maxLength: 40, 'aria-label': t('Name'),
        onChange: event => setName(event.target.value),
        onKeyDown: createOnEnter,
      }),
      problem ? h('span', { className: 'bt-note bt-danger' }, hostText(problem))
        : clash ? h('span', { className: 'bt-note bt-danger' }, t('A Bot named {name} already exists', { name: finalName })) : null),
    // Only the Settings entry asks what the Bot does; New chat keeps its short form.
    inline ? h('label', { className: 'bt-field' },
      h('span', { className: 'bt-field-label' }, t('Label')),
      h('input', { className: 'bt-input', value: role, placeholder: t('Research, admin…'), maxLength: 24, 'aria-label': t('Label'), onChange: event => setRole(event.target.value), onKeyDown: createOnEnter })) : null,
    inline ? h('label', { className: 'bt-field' },
      h('span', { className: 'bt-field-label' }, t('Instructions')),
      h('textarea', { className: 'bt-input bt-input-area', value: instructions, placeholder: t('What this Bot is responsible for…'), 'aria-label': t('Instructions'), onChange: event => setInstructions(event.target.value) })) : null,
    local ? h('div', { className: 'bt-field' },
      h('span', { className: 'bt-field-label' }, t('Local agent')),
      h(CliList, { ...localAgents, selected: routeOf(chosen), onPick: pickAgent, actions })) : null,
    !local || chosen !== '' ? h('div', { className: 'bt-field' },
      h('span', { className: 'bt-field-label' }, t('Model'), local && reading ? h(ReadingModels) : null),
      h(ModelMenu, { bot: { id: 'new-bot', name: finalName, model: chosen || undefined, effort: chosenEffort }, roster, actions, wide: true, portalRef, onPick: (ref) => { if (local) { if (ref !== agentModel) { setAgentModel(ref); setAgentEffort(undefined) } return } if (ref !== model) { setModel(ref); setEffort(undefined) } }, onPickEffort: picked => (local ? setAgentEffort(picked ?? null) : setEffort(picked ?? null)) }),
      h('span', { className: 'bt-note' }, chosen
        ? t('The Bot runs on this model. You can change it later in its details.')
        : modelsFor(roster.models).length > 0
          ? t('Pick a model here, or the Bot asks for one in its chat.')
          : t('Add a provider and a model in DeepSeek Harness first, or pick one in the Bot\'s chat later.'))) : null,
    !local ? h('div', { className: 'bt-field' },
      h('span', { className: 'bt-field-label' }, t('Agent preset')),
      h(AgentPresetMenu, { value: agentPreset, presets, dsBotDefault, error: presetError, onPick: setPickedPreset, onRefresh: refreshPresets, allowReselect: true, wide: true, portalRef }),
      h('span', { className: createPresetError ? 'bt-note bt-danger' : 'bt-note', role: createPresetError ? 'alert' : undefined }, createPresetNote)) : null,
    error ? h('div', { className: 'bt-error', role: 'alert', style: { padding: 0 } }, error) : null,
    h('div', { className: 'bt-create-foot' },
      h('button', { type: 'button', className: 'bt-soft', onClick: onBack }, canGoBack ? t('Back') : t('Cancel')),
      h('button', { type: 'button', className: 'bt-send bt-create-go', disabled: blocked, onClick: () => void create() }, busy ? t('Creating…') : t('Create'))))
  if (inline) return h('div', { className: 'bt-create-inline', role: 'group', 'aria-label': t('Create Bot') }, card)
  return h('div', { ref: dialogRef, className: 'bt-create', role: 'dialog', 'aria-modal': true, 'aria-label': t('Create Bot') },
    h('div', { className: 'bt-create-head' },
      canGoBack ? h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': t('Back to new chat'), onClick: onBack }, h(ChevronLeftIcon)) : h('span', { className: 'bt-create-gap' }),
      h('span', { className: 'bt-create-title' }, t('Create Bot')),
      h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': t('Close'), onClick: () => actions.closeOverlay() }, h(CloseIcon))),
    h('div', { className: 'bt-create-body' }, card))
}
