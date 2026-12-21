// Shared `/new-part` command model for Bot DM and group chats (both Desktop App and DSH plugin).
// Handles parsing (`/new-part`, Chinese aliases, and group `/new-part @Bot...`), validation
// (refusing unknown members, invalid arguments, and attachments without losing the draft),
// host invocation, and localized outcome formatting.
import { currentPart } from './text.js'
import { language, t } from './i18n.js'
import { mentionSpans } from '../shared/mentions.js'
import { NEW_PART_ALIASES, parseNewPartLine } from '../shared/new-part-syntax.js'

export { NEW_PART_ALIASES, parseNewPartLine }
export const NEW_PART_SOURCE = 'ds-bot-new-part'

const LOADING_REFUSAL = 'DS Bot is still loading this chat.'
const ATTACHMENT_REFUSAL = '/new-part does not take attachments.'
const OLDER_PART_REFUSAL = 'Open the current part to start a new part.'
const DM_ARGS_REFUSAL = 'Use /new-part with no arguments in a direct chat.'
const GROUP_ARGS_REFUSAL = 'Use /new-part for all idle Bots, or /new-part @Bot to pick specific members.'
const CHAT_GONE_REFUSAL = 'This chat is no longer available.'
const UNAVAILABLE_REFUSAL = 'Could not start a new part right now'

const CJK_LIST_LOCALES = new Set(['zh', 'zh-TW', 'ja'])

function joinNames(entries) {
  const names = entries.map(entry => (typeof entry === 'string' ? entry : entry?.name)).filter(Boolean)
  const sep = CJK_LIST_LOCALES.has(language()) ? '、' : ', '
  return names.join(sep)
}

export function newPartSurface(roster, sessionId) {
  if (!roster?.ready) return 'unknown'
  if (roster.roomsById?.[sessionId]) return 'group'
  if (roster.byId?.[sessionId]) return 'bot'
  return 'other'
}

function stripSpans(text, spans) {
  if (spans.length === 0) return text
  let out = ''
  let cursor = 0
  for (const span of spans) {
    out += `${text.slice(cursor, span.start)} `
    cursor = span.end
  }
  return out + text.slice(cursor)
}

// Resolves group `/new-part` arguments against the room's members using the canonical mention rules.
// Empty args or `@all`/`@everyone`/`@所有人`/`@全体` target all idle members in the room.
// Matches against all team Bots first (longest-match-first) so an outside Bot whose name includes
// punctuation (e.g. `@Doc,`) is reported as an unknown group member instead of matching member `Doc`.
export function parseGroupNewPartArgs(args, room, roster) {
  const trimmed = String(args ?? '').trim()
  if (trimmed === '') return { ok: true, botIds: undefined, all: true }
  const memberIds = new Set(room?.members ?? [])
  const allBots = []
  const seenBot = new Set()
  for (const bot of [...(roster?.bots ?? []), ...(room?.members ?? []).map(id => roster?.byId?.[id])]) {
    if (!bot || seenBot.has(bot.id)) continue
    seenBot.add(bot.id)
    allBots.push(bot)
  }
  const spans = mentionSpans(trimmed, allBots)
  const remainder = stripSpans(trimmed, spans)
  const leftover = remainder.replace(/[\s,，、;；]+/g, ' ').trim()
  const unknown = []
  const seenUnknown = new Set()
  const addUnknown = (name) => {
    if (!name || seenUnknown.has(name)) return
    seenUnknown.add(name)
    unknown.push(name)
  }
  for (const span of spans) {
    if (span.bot && !memberIds.has(span.bot.id)) addUnknown(span.bot.name)
  }
  if (leftover !== '') {
    const extraTokens = leftover.split(/\s+/).filter(Boolean)
    if (!extraTokens.every(token => token.startsWith('@') && token.length > 1)) {
      return { ok: false, error: 'invalid-args' }
    }
    for (const token of extraTokens) addUnknown(token.slice(1))
  }
  if (unknown.length > 0) return { ok: false, error: 'unknown-member', unknown }
  if (spans.length === 0) return { ok: false, error: 'invalid-args' }
  if (spans.some(span => span.all === true)) return { ok: true, botIds: undefined, all: true }
  const botIds = []
  const seen = new Set()
  for (const span of spans) {
    if (!span.bot || seen.has(span.bot.id)) continue
    seen.add(span.bot.id)
    botIds.push(span.bot.id)
  }
  if (botIds.length === 0) return { ok: false, error: 'invalid-args' }
  return { ok: true, botIds, all: false }
}

export function formatGroupNewPartOutcome(result) {
  const switched = Array.isArray(result?.switched) ? result.switched : []
  const alreadyClean = Array.isArray(result?.alreadyClean) ? result.alreadyClean : []
  const skipped = Array.isArray(result?.skipped) ? result.skipped : []
  const busySkipped = skipped.filter(entry => entry?.reason !== 'failed')
  const failedSkipped = skipped.filter(entry => entry?.reason === 'failed')

  if (switched.length > 0 && skipped.length === 0) {
    return {
      tone: 'success',
      text: t('Started a clean part for {names}', { names: joinNames(switched) }),
    }
  }
  if (switched.length > 0 && skipped.length > 0) {
    if (busySkipped.length > 0 && failedSkipped.length > 0) {
      return {
        tone: 'warn',
        text: t('Started a clean part for {switched}; skipped busy: {busy}; could not switch: {failed}', {
          switched: joinNames(switched),
          busy: joinNames(busySkipped),
          failed: joinNames(failedSkipped),
        }),
      }
    }
    if (busySkipped.length === 0) {
      return {
        tone: 'warn',
        text: t('Started a clean part for {switched}; could not switch: {failed}', {
          switched: joinNames(switched),
          failed: joinNames(failedSkipped),
        }),
      }
    }
    return {
      tone: 'warn',
      text: t('Started a clean part for {switched}; skipped busy: {busy}', {
        switched: joinNames(switched),
        busy: joinNames(busySkipped),
      }),
    }
  }
  if (alreadyClean.length > 0 && skipped.length > 0) {
    if (busySkipped.length > 0 && failedSkipped.length > 0) {
      return {
        tone: 'warn',
        text: t('{clean} already in a clean part; skipped busy: {busy}; could not switch: {failed}', {
          clean: joinNames(alreadyClean),
          busy: joinNames(busySkipped),
          failed: joinNames(failedSkipped),
        }),
      }
    }
    if (busySkipped.length === 0) {
      return {
        tone: 'warn',
        text: t('{clean} already in a clean part; could not switch: {failed}', {
          clean: joinNames(alreadyClean),
          failed: joinNames(failedSkipped),
        }),
      }
    }
    return {
      tone: 'warn',
      text: t('{clean} already in a clean part; skipped busy: {busy}', {
        clean: joinNames(alreadyClean),
        busy: joinNames(busySkipped),
      }),
    }
  }
  if (alreadyClean.length > 0) {
    if (alreadyClean.length === 1) {
      return {
        tone: 'info',
        text: t('{name} is already in a clean part', { name: alreadyClean[0].name }),
      }
    }
    return {
      tone: 'info',
      text: t('{names} are already in a clean part', { names: joinNames(alreadyClean) }),
    }
  }
  if (busySkipped.length > 0 && failedSkipped.length > 0) {
    return {
      tone: 'error',
      text: t('Wait for busy Bots: {busy}; could not switch: {failed}', {
        busy: joinNames(busySkipped),
        failed: joinNames(failedSkipped),
      }),
    }
  }
  if (failedSkipped.length > 0) {
    return {
      tone: 'error',
      text: t('Could not start a new part for {names}', { names: joinNames(failedSkipped) }),
    }
  }
  if (busySkipped.length > 0) {
    if (busySkipped.length === 1) {
      return {
        tone: 'error',
        text: t('Wait for {name} to finish before starting a new part', { name: busySkipped[0].name }),
      }
    }
    return {
      tone: 'error',
      text: t('Wait for busy Bots to finish before starting a new part: {names}', { names: joinNames(busySkipped) }),
    }
  }
  return {
    tone: 'error',
    text: t(UNAVAILABLE_REFUSAL),
  }
}

export async function runGroupNewPart({ room, actions, botIds }) {
  if (!room || typeof actions?.groupNewPart !== 'function') return undefined
  const result = await actions.groupNewPart(room.id, botIds === undefined ? undefined : { botIds })
  const outcome = formatGroupNewPartOutcome(result)
  if (outcome.tone === 'error') {
    const skipped = Array.isArray(result?.skipped) ? result.skipped : []
    const hasBusy = skipped.some(entry => entry?.reason !== 'failed')
    throw Object.assign(new Error(outcome.text), { code: hasBusy ? 'bot/busy' : 'bot/unavailable', result })
  }
  actions.notice?.(outcome.text, { tone: outcome.tone })
  return { result, outcome }
}

function liveRoster(roster) {
  if (typeof roster?.getSnapshot === 'function' && typeof roster?.subscribe === 'function') return roster
  return undefined
}

function readRoster(roster) {
  return typeof roster?.getSnapshot === 'function' ? roster.getSnapshot() : roster
}

function abortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason
  return new Error('slash adjudication aborted')
}

function whenRosterReady(roster, signal) {
  const current = readRoster(roster)
  if (current?.ready) return Promise.resolve(current)
  const live = liveRoster(roster)
  if (!live) return Promise.reject(new Error(t(LOADING_REFUSAL)))
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal))
      return
    }
    let gate = true
    let off = () => {}
    const stop = () => {
      off()
      off = () => {}
      signal?.removeEventListener('abort', onAbort)
    }
    const finish = () => {
      const next = live.getSnapshot()
      if (!next?.ready) return
      stop()
      resolve(next)
    }
    const onAbort = () => {
      stop()
      reject(abortError(signal))
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    off = live.subscribe(() => {
      if (!gate) finish()
    })
    gate = false
    finish()
  })
}

export function resolveNewPartCommand(roster, sessionId, parsed, envelope = {}) {
  const surface = newPartSurface(roster, sessionId)
  if (surface === 'other') return undefined
  if (surface !== 'bot' && surface !== 'group') throw new Error(t(LOADING_REFUSAL))
  if ((envelope.attachments ?? 0) > 0 || (envelope.quotes ?? 0) > 0) {
    throw new Error(t(ATTACHMENT_REFUSAL))
  }
  if (surface === 'bot') {
    const bot = roster.byId?.[sessionId]
    if (!bot || currentPart(bot) !== sessionId) throw new Error(t(OLDER_PART_REFUSAL))
    if (!parsed.bare) throw new Error(t(DM_ARGS_REFUSAL))
    return { kind: 'bot', bot, sessionId }
  }
  const room = roster.roomsById?.[sessionId]
  if (!room || currentPart(room) !== sessionId) throw new Error(t(OLDER_PART_REFUSAL))
  const parsedArgs = parseGroupNewPartArgs(parsed.args, room, roster)
  if (!parsedArgs.ok) {
    if (parsedArgs.error === 'unknown-member') {
      throw new Error(t('Unknown group member: {names}', { names: joinNames(parsedArgs.unknown) }))
    }
    throw new Error(t(GROUP_ARGS_REFUSAL))
  }
  return { kind: 'group', room, sessionId, botIds: parsedArgs.botIds }
}

export function newPartQueryMatches(query) {
  const needle = String(query ?? '').trim().toLowerCase()
  if (needle === '') return true
  if ('new-part'.includes(needle)) return true
  if (t('Start a new part').toLowerCase().includes(needle)) return true
  return NEW_PART_ALIASES.some(alias => alias.toLowerCase().includes(needle))
}

export function matchNewPartSpace(roster, sessionId, token) {
  const parsed = parseNewPartLine(token)
  if (!parsed || !parsed.bare) return undefined
  const snap = readRoster(roster)
  if (!snap?.ready) return undefined
  const surface = newPartSurface(snap, sessionId)
  if (surface !== 'bot' && surface !== 'group') return undefined
  const entry = surface === 'group' ? snap.roomsById?.[sessionId] : snap.byId?.[sessionId]
  if (!entry || currentPart(entry) !== sessionId) return undefined
  return { claim: true, surface, token: `${parsed.token} ` }
}

export async function matchNewPartClaim(roster, sessionId, token, signal) {
  const parsed = parseNewPartLine(token)
  if (!parsed || !parsed.bare) return undefined
  const snap = readRoster(roster)?.ready ? readRoster(roster) : await whenRosterReady(roster, signal)
  const surface = newPartSurface(snap, sessionId)
  if (surface !== 'bot' && surface !== 'group') return undefined
  const entry = surface === 'group' ? snap.roomsById?.[sessionId] : snap.byId?.[sessionId]
  if (!entry || currentPart(entry) !== sessionId) return undefined
  return { surface, token: `${parsed.token} ` }
}

// Adjudicates Enter on `/new-part ...` (and localized aliases) for both Desktop App and DSH plugin.
export async function matchNewPartEnter(roster, sessionId, line, envelope, signal) {
  const parsed = parseNewPartLine(line)
  if (!parsed) return undefined
  const attachments = envelope?.attachments ?? 0
  const quotes = envelope?.quotes ?? 0
  const snap = readRoster(roster)?.ready ? readRoster(roster) : await whenRosterReady(roster, signal)
  const resolved = resolveNewPartCommand(snap, sessionId, parsed, { attachments, quotes })
  if (resolved === undefined) return undefined
  return { claim: true, resolved }
}

export async function submitNewPart({ roster, sessionId, line, args, attachments = [], quotes = 0, actions }) {
  const parsed = line !== undefined
    ? parseNewPartLine(line)
    : { token: '/new-part', args: String(args ?? ''), bare: String(args ?? '').trim() === '', isAlias: false }
  if (!parsed) throw new Error(t(UNAVAILABLE_REFUSAL))
  const snap = readRoster(roster)
  const resolved = resolveNewPartCommand(snap, sessionId, parsed, {
    attachments: Array.isArray(attachments) ? attachments.length : Number(attachments) || 0,
    quotes,
  })
  // Never resolve `undefined` from a claimed command: DSH's input facade ignores `undefined`
  // outcomes and leaves the composer stuck in `submitting` phase.
  if (resolved === undefined) throw new Error(t(CHAT_GONE_REFUSAL))
  if (resolved.kind === 'bot') {
    if (typeof actions?.newPart !== 'function') throw new Error(t(UNAVAILABLE_REFUSAL))
    await actions.newPart(resolved.bot.id, sessionId, { manual: true, clean: true })
    return { kind: 'success' }
  }
  if (typeof actions?.groupNewPart !== 'function') throw new Error(t(UNAVAILABLE_REFUSAL))
  await runGroupNewPart({ room: resolved.room, actions, botIds: resolved.botIds })
  return { kind: 'success' }
}
