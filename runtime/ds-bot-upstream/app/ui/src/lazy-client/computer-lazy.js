import { probeAppAccess, probeComputerHandoff } from '../../../../ds-bot/src/client/request-registry.js'
import { createChunkLoader, createLazyGate, createLazyPass } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/computer.js'),
  /\/computer(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

export function computerLeasesOf(live) {
  const leases = Array.isArray(live?.leases) ? live.leases : []
  const waiting = Object.entries(live?.bots ?? {}).filter(([, entry]) => entry?.waitingFor === 'user-idle')
  return { leases, waiting, total: leases.length + waiting.length }
}

export const AppAccessCall = createLazyPass(loadMod, 'AppAccessCall')
export const ComputerCallRow = createLazyPass(loadMod, 'ComputerCallRow')
export const ComputerHandoffCall = createLazyPass(loadMod, 'ComputerHandoffCall')
export const AppAccessTail = createLazyGate(loadMod, 'AppAccessTail', ({ ctx }) => {
  const botId = ctx.use.roster(v => v.byId?.[ctx.sessionId]?.id ?? null)
  return ctx.use.computer(m => (botId ? probeAppAccess({ byId: { [ctx.sessionId]: { id: botId } } }, m, ctx.sessionId) : false))
})
export const ComputerHandoffTail = createLazyGate(loadMod, 'ComputerHandoffTail', ({ ctx }) => {
  const botId = ctx.use.roster(v => v.byId?.[ctx.sessionId]?.id ?? null)
  return ctx.use.computer(m => (botId ? probeComputerHandoff({ byId: { [ctx.sessionId]: { id: botId } } }, m, ctx.sessionId) : false))
})
export const ComputerIslandPod = createLazyGate(loadMod, 'ComputerIslandPod', props => props.useComputer?.(live => computerLeasesOf(live).total > 0) === true)
