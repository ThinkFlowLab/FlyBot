// DSH `inputTriggers` source for `/new-part` (bare, Chinese aliases, and group `/new-part @Bot`).
// Kept separate from `command-actions.js` so Desktop App's eager menu code does not statically
// import the full group mention/formatting runtime into the initial bundle.
import { RefreshIcon } from './icons.js'
import { t } from './i18n.js'
import {
  NEW_PART_SOURCE,
  matchNewPartClaim,
  matchNewPartEnter,
  matchNewPartSpace,
  newPartQueryMatches,
  submitNewPart,
} from './new-part-model.js'
import { currentPart } from './text.js'

const NEW_PART = 'new-part'

// Using a `CommandClaim` source instead of a `commandUi` `kind: 'action'` guarantees attachments
// are refused and drafts stay intact when Bots are busy or arguments are invalid.
export function newPartSource({ roster, actions }) {
  const canStartNewPart = (snap, sessionId) => {
    const room = snap?.roomsById?.[sessionId]
    if (room !== undefined) {
      return typeof actions?.groupNewPart === 'function' && currentPart(room) === sessionId
    }
    if (typeof actions?.newPart !== 'function') return false
    const bot = snap?.byId?.[sessionId]
    return bot !== undefined && currentPart(bot) === sessionId
  }
  const hasActionFor = (kind) => (kind === 'group' ? typeof actions?.groupNewPart === 'function' : typeof actions?.newPart === 'function')
  const claimFor = (sessionId, { token = `/${NEW_PART} `, line } = {}) => {
    const isGroup = roster.getSnapshot()?.roomsById?.[sessionId] !== undefined
    return {
      name: NEW_PART,
      token,
      ...(isGroup ? { hint: '@Bot' } : {}),
      submit: (args, actx, attachments) => {
        void actx
        return submitNewPart({
          roster: roster.getSnapshot(),
          sessionId,
          ...(line !== undefined ? { line } : { args }),
          attachments,
          actions,
        })
      },
    }
  }
  return {
    trigger: '/',
    name: NEW_PART_SOURCE,
    order: -45,
    showGroupTitle: false,
    async candidates(session, req) {
      if (req?.position === 'inline') return []
      const snap = roster.getSnapshot()
      if (!canStartNewPart(snap, session.sessionId)) return []
      if (!newPartQueryMatches(req?.query)) return []
      const isGroup = snap.roomsById?.[session.sessionId] !== undefined
      return [{
        name: NEW_PART,
        label: t('Start a new part'),
        description: isGroup
          ? t('Start a clean part for idle Bots here, or add @Bot')
          : t('Start a clean conversation part; earlier messages stay searchable'),
        icon: RefreshIcon,
        ...(isGroup ? { hint: '@Bot' } : {}),
        value: NEW_PART,
      }]
    },
    onPick(pick) {
      if (pick?.action === 'drill') return undefined
      if (!canStartNewPart(roster.getSnapshot(), pick.session.sessionId)) return undefined
      return { claim: claimFor(pick.session.sessionId) }
    },
    matchSpace(session, token) {
      const outcome = matchNewPartSpace(roster.getSnapshot(), session.sessionId, token)
      if (outcome === undefined || !hasActionFor(outcome.surface)) return undefined
      return { claim: claimFor(session.sessionId, { token: outcome.token }) }
    },
    matchClaim(session, token, signal) {
      return matchNewPartClaim(roster, session.sessionId, token, signal).then((outcome) => {
        if (outcome === undefined || !hasActionFor(outcome.surface)) return undefined
        return claimFor(session.sessionId, { token: outcome.token })
      })
    },
    matchEnter(session, line, signal, envelope) {
      return matchNewPartEnter(roster, session.sessionId, line, envelope, signal)
        .then((outcome) => {
          if (outcome === undefined || !hasActionFor(outcome.resolved?.kind)) return undefined
          return { claim: claimFor(session.sessionId, { line }) }
        })
    },
  }
}
