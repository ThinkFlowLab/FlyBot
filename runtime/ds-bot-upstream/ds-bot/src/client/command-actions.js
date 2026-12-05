// DS Bot's own actions in the `/` menu of a Bot's chat and a group chat. The DSH
// command rows cannot be removed from that menu through the documented client API (the
// `/` source registry is global and offers no per-Session filtering); the host module
// `agent-commands.js` stops their execution there. This module only adds rows:
//
//   - Scheduled task (`/scheduled-task`) opens this chat's scheduled tasks.
//   - Start a new part (`/new-part`) opens a clean conversation part in a Bot's own chat;
//     earlier messages remain searchable in history.
//   - In a group chat, a bare `/goal` opens DS Bot's group goal instead of DSH's goal
//     command. The DSH row stays; the decoration replaces its bare invocation only.
//
// "Reference a chat" stays in the composer's "+" menu: a command action receives the
// Session only, never the composer's caret/insertion, and the reference menu opens at
// that insertion.
import { quietly } from './diagnostics.js'
import { ClockIcon, RefreshIcon } from './icons.js'
import { hostText, t } from './i18n.js'
import { currentPart } from './text.js'

// The contribution name; DSH rejects a contribution whose name collides with a host
// command, so it is namespaced and unlikely to collide.
export const SCHEDULED_TASK = 'scheduled-task'
export const NEW_PART = 'new-part'

export function commandEntries({ roster, actions }) {
  const botEntry = sessionId => roster.getSnapshot().byId?.[sessionId]
  const entry = (sessionId) => {
    const snapshot = roster.getSnapshot()
    return snapshot.byId?.[sessionId] ?? snapshot.roomsById?.[sessionId]
  }
  const isRoom = sessionId => roster.getSnapshot().roomsById?.[sessionId] !== undefined
  const isBotSurface = sessionId => entry(sessionId) !== undefined
  const canStartNewPart = (sessionId) => {
    if (typeof actions?.newPart !== 'function' || isRoom(sessionId)) return false
    const bot = botEntry(sessionId)
    return bot !== undefined && currentPart(bot) === sessionId
  }
  return {
    contributions: [{
      name: SCHEDULED_TASK,
      label: () => t('Scheduled task'),
      description: () => t('Open the scheduled tasks of this chat'),
      icon: ClockIcon,
      available: session => isBotSurface(session?.sessionId),
      ui: {
        kind: 'action',
        run(session) {
          const target = entry(session?.sessionId)
          if (target !== undefined) actions.openSettings('schedules', `${isRoom(session.sessionId) ? 'room' : 'bot'}:${target.id}`)
        },
      },
    }, {
      name: NEW_PART,
      label: () => t('Start a new part'),
      description: () => t('Start a clean conversation part; earlier messages stay searchable'),
      aliases: ['换段', '新的一段', '换到新的一段'],
      icon: RefreshIcon,
      available: session => canStartNewPart(session?.sessionId),
      ui: {
        kind: 'action',
        run(session) {
          const target = botEntry(session?.sessionId)
          if (target === undefined || !canStartNewPart(session?.sessionId)) return undefined
          return actions.newPart(target.id, session.sessionId, { manual: true, clean: true })
        },
      },
    }],
    decorations: [{
      name: 'goal',
      available: session => isRoom(session?.sessionId),
      ui: {
        kind: 'action',
        run(session) {
          const room = roster.getSnapshot().roomsById?.[session?.sessionId]
          if (room !== undefined) actions.composeGoal(room.id)
        },
      },
    }],
  }
}

export function installCommandActions(ctx, { roster, actions }) {
  return ctx.inject(['commandUi'], (scope) => {
    scope.effect(() => {
      const entries = commandEntries({ roster, actions })
      const reportError = (name) => {
        const log = quietly(`command/${name}`)
        return (error) => {
          actions.notice?.(hostText(error?.message ?? String(error)))
          log(error)
        }
      }
      const wrap = (entry) => {
        // `aliases` is a desktop composer-menu extension, not part of DSH's CommandContribution contract.
        const { aliases: _desktopAliases, ...dshEntry } = entry
        if (dshEntry.ui?.kind !== 'action' || typeof dshEntry.ui.run !== 'function') return dshEntry
        return {
          ...dshEntry,
          ui: {
            ...dshEntry.ui,
            run(session) {
              try {
                void Promise.resolve(dshEntry.ui.run(session)).catch(reportError(dshEntry.name))
              } catch (error) {
                reportError(dshEntry.name)(error)
              }
            },
          },
        }
      }
      const disposers = [
        ...entries.contributions.map(contribution => scope.commandUi.register(wrap(contribution))),
        ...entries.decorations.map(decoration => scope.commandUi.decorate(wrap(decoration))),
      ]
      return () => {
        for (const dispose of disposers) {
          try { dispose?.() } catch { /* the fiber is going away */ }
        }
      }
    }, 'ds-bot: bot command actions')
  })
}
