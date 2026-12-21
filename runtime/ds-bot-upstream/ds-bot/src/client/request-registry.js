// Pure data registry for conversation-tail request cards + unified TailContext factory.
//
// Zero React component imports, zero `deep-view*` imports (enforced by ui-architecture-guard).
// Both DSH plugin (`plugin-tail.js`) and Desktop (`app/ui/src/chat-tail.js`) assemble
// their ordered request kinds through `defineRequestKinds`, and Desktop lazy wrappers
// share the exact `coldProbe` predicates defined here.
import { currentPart } from './text.js'
import { heldCardKey } from './sources.js'
import { foregroundApprovalsOf } from './approval-match.js'

const VALID_SCOPES = new Set(['any', 'dm', 'room'])

const EMPTY_OBJ = Object.freeze({})
const EMPTY_LIST = Object.freeze([])
const EMPTY_WORK = Object.freeze({ bots: EMPTY_OBJ, rooms: EMPTY_OBJ, approvals: EMPTY_LIST })
const EMPTY_SESSIONS = Object.freeze({ ids: EMPTY_LIST, byId: EMPTY_OBJ })
const EMPTY_MAP = new Map()
const CONNECTED_STATE = Object.freeze({ status: 'connected' })

const NO_OBJ_HOOK = selector => selector(EMPTY_OBJ)
const NO_LIST_HOOK = selector => selector(EMPTY_LIST)
const NO_WORK_HOOK = selector => selector(EMPTY_WORK)
const NO_SESSIONS_HOOK = selector => selector(EMPTY_SESSIONS)
const NO_MAP_HOOK = selector => selector(EMPTY_MAP)
const NO_CONN_HOOK = selector => selector(CONNECTED_STATE)
const NO_NULL_HOOK = selector => selector(null)

/**
 * Validates and freezes an ordered list of request-kind descriptors.
 *
 * @typedef {Object} RequestKindEntry
 * @property {string} kind
 * @property {number} order
 * @property {'any'|'dm'|'room'} scope
 * @property {(ctx: TailContext) => boolean} [coldProbe]
 * @property {(ctx: TailContext) => any} render
 *
 * @param {RequestKindEntry[]} entries
 * @returns {readonly RequestKindEntry[]}
 */
export function defineRequestKinds(entries) {
  if (!Array.isArray(entries)) {
    throw new TypeError('defineRequestKinds: entries must be an array')
  }
  const seenKinds = new Set()
  const seenOrders = new Set()
  const normalized = entries.map((entry, idx) => {
    if (!entry || typeof entry !== 'object') {
      throw new TypeError(`defineRequestKinds: entry[${idx}] must be an object`)
    }
    const { kind, order, scope = 'any', coldProbe, render } = entry
    if (typeof kind !== 'string' || kind.trim() === '') {
      throw new TypeError(`defineRequestKinds: entry[${idx}] requires a non-empty string kind`)
    }
    if (seenKinds.has(kind)) {
      throw new Error(`defineRequestKinds: duplicate kind "${kind}"`)
    }
    seenKinds.add(kind)
    if (typeof order !== 'number' || !Number.isFinite(order)) {
      throw new TypeError(`defineRequestKinds: entry "${kind}" requires a finite numeric order`)
    }
    if (seenOrders.has(order)) {
      throw new Error(`defineRequestKinds: duplicate order ${order} on "${kind}"`)
    }
    seenOrders.add(order)
    if (!VALID_SCOPES.has(scope)) {
      throw new TypeError(`defineRequestKinds: entry "${kind}" has invalid scope "${scope}"`)
    }
    if (typeof render !== 'function') {
      throw new TypeError(`defineRequestKinds: entry "${kind}" requires a render function`)
    }
    if (coldProbe !== undefined && typeof coldProbe !== 'function') {
      throw new TypeError(`defineRequestKinds: entry "${kind}" coldProbe must be a function`)
    }
    return Object.freeze({
      kind,
      order,
      scope,
      ...(coldProbe ? { coldProbe } : {}),
      render,
    })
  })
  normalized.sort((a, b) => a.order - b.order)
  return Object.freeze(normalized)
}

/**
 * Filters request kinds by conversation scope (`dm` / `room` / `any`) in ascending `order`.
 * Pure — never invokes `entry.render`.
 *
 * @param {readonly RequestKindEntry[]} entries
 * @param {{ isRoom?: boolean }} ctx
 * @returns {RequestKindEntry[]}
 */
export function visibleKinds(entries, ctx) {
  if (!Array.isArray(entries) || entries.length === 0) return []
  const isRoom = Boolean(ctx?.isRoom)
  const filtered = entries.filter((entry) => {
    if (!entry) return false
    if (entry.scope === 'any') return true
    if (entry.scope === 'room') return isRoom
    return !isRoom
  })
  return filtered.sort((a, b) => a.order - b.order)
}

/**
 * Normalizes DSH slot hooks and Desktop `team.hooks` into one uniform `TailContext`.
 * Missing hooks default to stable NOOP selector hooks so callers never pass 9 fallback stubs.
 *
 * @typedef {Object} TailContext
 * @property {string} sessionId
 * @property {string|undefined} botId
 * @property {string|null} subagentSessionId
 * @property {boolean} isRoom
 * @property {boolean} isClassic
 * @property {boolean} readOnly
 * @property {object} actions
 * @property {object} use
 * @property {any} pendingInteraction
 * @property {(cardsState: object, callKey: string, targetSessionId?: string) => boolean} isDrawn
 * @property {(heldState: object, kind: string, id: string, targetSessionId?: string) => boolean} isHeld
 * @property {(callKey: string, targetSessionId?: string) => boolean} useDrawn
 * @property {(kind: string, id: string, targetSessionId?: string) => boolean} useHeld
 */
export function makeTailContext({
  sessionId = '',
  botId = undefined,
  subagentSessionId = null,
  isRoom = false,
  isClassic = false,
  readOnly = false,
  actions = EMPTY_OBJ,
  hooks = EMPTY_OBJ,
  pendingInteraction = null,
} = {}) {
  const hBag = hooks ?? EMPTY_OBJ
  const useBag = {
    roster: hBag.useRoster ?? NO_OBJ_HOOK,
    cards: hBag.useCards ?? NO_OBJ_HOOK,
    heldCards: hBag.useHeldCards ?? NO_OBJ_HOOK,
    computer: hBag.useComputer ?? NO_OBJ_HOOK,
    browserHolds: hBag.useBrowserHolds ?? NO_OBJ_HOOK,
    browserTabs: hBag.useBrowserTabs ?? NO_OBJ_HOOK,
    browserPages: hBag.useBrowserPages ?? NO_OBJ_HOOK,
    work: hBag.useWork ?? NO_WORK_HOOK,
    connection: hBag.useConnection ?? NO_CONN_HOOK,
    ui: hBag.useUi ?? NO_OBJ_HOOK,
    sessionStatus: hBag.useSessionStatus ?? NO_MAP_HOOK,
    pendingInteractions: hBag.usePendingInteractions ?? NO_MAP_HOOK,
    sessions: hBag.useSessions ?? NO_SESSIONS_HOOK,
    session: hBag.useSession ?? NO_NULL_HOOK,
    userQuestions: NO_LIST_HOOK,
  }
  for (const [name, fn] of Object.entries(hBag)) {
    if (typeof fn !== 'function' || name.length <= 3 || !name.startsWith('use')) continue
    const key = name[3].toLowerCase() + name.slice(4)
    if (useBag[key] === undefined || useBag[key] === NO_LIST_HOOK || useBag[key] === NO_OBJ_HOOK) {
      useBag[key] = fn
    }
  }
  const use = Object.freeze(useBag)

  const isDrawn = (cardsState, callKey, targetSessionId = sessionId) => Boolean(
    callKey && targetSessionId && cardsState?.[targetSessionId]?.[callKey] > 0,
  )
  const isHeld = (heldState, kind, id, targetSessionId = sessionId) => Boolean(
    id !== undefined && id !== null && targetSessionId && heldState?.[targetSessionId]?.[heldCardKey(kind, id)] > 0,
  )

  return Object.freeze({
    sessionId,
    botId,
    subagentSessionId,
    isRoom: Boolean(isRoom),
    isClassic: Boolean(isClassic),
    readOnly: Boolean(readOnly),
    actions: actions ?? EMPTY_OBJ,
    use,
    pendingInteraction,
    isDrawn,
    isHeld,
    useDrawn: (callKey, targetSessionId = sessionId) => use.cards(state => isDrawn(state, callKey, targetSessionId)),
    useHeld: (kind, id, targetSessionId = sessionId) => use.heldCards(state => isHeld(state, kind, id, targetSessionId)),
  })
}

// -------------------------------------------------------------------------
// Single-source-of-truth cheap synchronous cold probes used by Desktop lazy
// wrappers and registry entries to avoid loading optional chunks on cold start.

const isLocalRoute = route => typeof route === 'string' && route.startsWith('local-')

export const TAIL_ORDER = Object.freeze({
  SESSION_RECOVERY: 5,
  MODEL_CHOICE: 10,
  INTERACTION: 20,
  ASK_USER: 30,
  SHOW_VIEW: 40,
  REQUEST_SECRET: 50,
  REQUEST_CONNECTOR: 60,
  MAIL_SEND: 61,
  BROWSER_HANDOFF: 70,
  COMPUTER_HANDOFF: 71,
  APP_ACCESS: 72,
  APPROVAL: 80,
  CLASSIC_PLAN: 81,
  CLASSIC_QUESTION: 82,
  BTW: 90,
  LEARNING: 91,
})

export function probeSessionRecovery(roster, sessionId) {
  return Boolean(sessionId && roster?.corruptSessions?.[sessionId])
}

export function probeModelChoiceState(roster, sessionId) {
  const bot = roster?.byId?.[sessionId]
  const shown = Boolean(bot) && currentPart(bot) === sessionId && roster?.ready === true
  if (!shown) return 0
  if (isLocalRoute(bot.model)) return 1
  const models = (Array.isArray(roster.models) ? roster.models : []).filter(m => m && m.hidden !== true)
  const lost = bot.model ? (models.length > 0 && !models.some(model => model.ref === bot.model)) : false
  return (!bot.model || lost) ? 2 : 1
}

export function probeQuestion(roster, sessionId) {
  return roster?.questions?.[sessionId] !== undefined
}

export function probeView(roster, sessionId) {
  return Boolean(roster?.views?.[sessionId])
}

export function probeSecret(roster, sessionId) {
  const bot = roster?.byId?.[sessionId]
  if (!bot || currentPart(bot) !== sessionId) return false
  const list = roster.secretRequests?.[bot.id]
  return Array.isArray(list) && list.some(entry => entry.roomId === undefined && entry.status === 'pending')
}

export function probeConnector(roster, sessionId) {
  const bot = roster?.byId?.[sessionId]
  if (!bot || currentPart(bot) !== sessionId) return false
  const list = roster.connectorRequests?.[bot.id]
  return Array.isArray(list) && list.some(entry => entry.status === 'pending')
}

export function probeMail(roster, sessionId) {
  const bot = roster?.byId?.[sessionId]
  if (!bot || currentPart(bot) !== sessionId) return false
  const list = roster.mailRequests?.[bot.id]
  return Array.isArray(list) && list.some(entry => entry.status === 'pending')
}

export function probeBrowserHandoff(roster, holds, sessionId) {
  const bot = roster?.byId?.[sessionId]
  const hold = bot ? holds?.[bot.id] : undefined
  return Boolean(bot && hold?.callId !== undefined)
}

export function probeComputerHandoff(roster, computer, sessionId) {
  const bot = roster?.byId?.[sessionId]
  return Boolean(bot && computer?.holds?.[bot.id])
}

export function probeAppAccess(roster, computer, sessionId) {
  const bot = roster?.byId?.[sessionId]
  if (!bot) return false
  return Object.values(computer?.asks ?? {}).some(item => item && item.botId === bot.id && item.roomId === undefined)
}

export function probeApproval(work, botId, sessionId, subagentSessionId = null) {
  return foregroundApprovalsOf(work?.approvals, botId, sessionId, subagentSessionId).length > 0
}

export function probeClassicPlan(list, sessionId) {
  return Array.isArray(list) && list.some(q => q?.sessionId === sessionId && q?.kind === 'plan-review')
}

export function probeClassicQuestion(list, sessionId) {
  return Array.isArray(list) && list.some(q => q?.sessionId === sessionId && q?.kind !== 'plan-review')
}

export function probeLearning(roster, sessionId, includeSettled = true) {
  const bot = roster?.byId?.[sessionId]
  if (!bot || currentPart(bot) !== sessionId) return false
  if ((roster.learning?.[bot.id]?.length ?? 0) > 0) return true
  if (includeSettled && (roster.learningSettled?.[bot.id]?.length ?? 0) > 0) return true
  return false
}

export function probeBtw(roster, sessionId) {
  if (!roster?.ready || roster.roomsById?.[sessionId]) return false
  const bot = roster.byId?.[sessionId]
  if (!bot) return false
  const list = roster.btwCards?.[bot.id]
  return Array.isArray(list) && list.some(card => card?.partId === sessionId)
}
