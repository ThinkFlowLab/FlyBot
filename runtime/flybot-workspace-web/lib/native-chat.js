// FlyBot private chats are Bot-owned native Session chains. Keep their
// stable saved ID separate from the live head that receives the next turn.
export class PrivateSteer {
  native

  take() {
    const native = this.native
    this.native = undefined
    return native
  }
}

export const currentSession = bot => bot?.sessionId ?? bot?.id
const segmentsOf = part => Array.isArray(part?.segments)
  ? part.segments.filter(segment => typeof segment?.sessionId === 'string' && segment.sessionId)
  : []

export function privateChatThread(bot, sessionId) {
  if (!bot || !sessionId) return undefined
  const current = currentSession(bot)
  const foreground = segmentsOf(bot)
  if (current === sessionId || foreground.some(part => part.sessionId === sessionId)) {
    return { sessionId: current, segments: foreground }
  }
  if (!Array.isArray(bot.openParts)) return undefined
  const index = bot.openParts.findIndex(part => typeof part?.sessionId === 'string' && part.sessionId
    && (part.sessionId === sessionId || segmentsOf(part).some(segment => segment.sessionId === sessionId)))
  if (index === -1) return undefined
  const part = bot.openParts[index]
  return { sessionId: part.sessionId, segments: segmentsOf(part), index }
}

export function addPrivateChat(rt, bot, part) {
  if (!part.sessionId || rt.chatOwners.has(part.sessionId) || rt.pastOwners?.has(part.sessionId)) {
    throw new Error('Native private Session is already owned')
  }
  bot.flybotWorkspace ??= {}
  bot.flybotWorkspace.managedOpenParts = true
  ;(bot.openParts ??= []).push(part)
  rt.chatOwners.set(part.sessionId, bot.id)
  for (const segment of segmentsOf(part)) {
    rt.chatOwners.delete(segment.sessionId)
    rt.pastOwners?.set(segment.sessionId, {botId: bot.id})
  }
}

export function ownsPrivateChatPart(rt, botId, sessionId) {
  const past = rt.pastOwners?.get(sessionId)
  const active = rt.chatOwners?.get(sessionId)
  return past ? past.botId === botId && past.roomId === undefined && (active === undefined || active === botId)
    : active === botId
}

export function livePrivateChat(rt, botId, savedSessionId) {
  if (!ownsPrivateChatPart(rt, botId, savedSessionId)) return undefined
  const bot = rt.botOf(botId)
  const thread = privateChatThread(bot, savedSessionId)
  if (!thread || rt.chatOwners?.get(thread.sessionId) !== botId || rt.pastOwners?.has(thread.sessionId)) return undefined
  if (thread.segments.length) {
    const ids = new Set([thread.sessionId, ...thread.segments.map(part => part.sessionId)])
    const mapped = new Set(Object.values(bot.flybotWorkspace?.sessionKeys ?? {}).filter(id => ids.has(id)))
    if (mapped.size > 1) return undefined
  }
  return thread.sessionId
}

// DS-Bot's steer hook only cuts a turn of the Bot's foreground chat
// (src/host/steer.js isActiveForeground: chatOf(botId) === sessionId). A FlyBot
// private chat is not that chat, so the field is borrowed for the length of one
// user steer. What was there before is kept next to it in the workspace record,
// so a save that runs inside the window still writes a valid foreground and a
// restart can put the host's own value back.
const borrowedForegrounds = new Set()

export function borrowForeground(rt, botId, sessionId) {
  const bot = rt.botOf?.(botId)
  if (!bot || typeof sessionId !== 'string' || !sessionId) return undefined
  if (rt.chatOf(botId) === sessionId) return undefined
  const hadOwn = Object.hasOwn(bot, 'sessionId')
  const previous = hadOwn ? bot.sessionId : undefined
  bot.flybotWorkspace ??= {}
  const marker = {hadOwn, session: sessionId, ...(hadOwn ? {previous} : {})}
  bot.flybotWorkspace.steerForeground = marker
  bot.sessionId = sessionId
  let restored = false
  const release = () => {
    if (restored) return
    restored = true
    borrowedForegrounds.delete(release)
    if (rt.botOf?.(botId) !== bot) return
    // The marker is ours whether or not the host moved the foreground on (its
    // threads and task handoff do); only a value still holding our borrow is
    // put back, so a newer host value is never overwritten.
    if (bot.flybotWorkspace?.steerForeground === marker) delete bot.flybotWorkspace.steerForeground
    if (rt.chatOf(botId) !== sessionId) return
    if (hadOwn) bot.sessionId = previous
    else delete bot.sessionId
  }
  borrowedForegrounds.add(release)
  return release
}

export function releaseBorrowedForegrounds() {
  for (const release of [...borrowedForegrounds]) {
    try { release() } catch {}
  }
}

// The chats the Bot's own record claims: its past segments and its open parts.
// This is the ownership test that still answers on start, before any chat is
// opened and before rt.chatOwners has been filled by addPrivateChat.
function recordedPrivateChat(bot, sessionId) {
  if (segmentsOf(bot).some(part => part.sessionId === sessionId)) return true
  return Array.isArray(bot.openParts) && bot.openParts.some(part => part?.sessionId === sessionId)
}

// A borrow left behind by a crash is undone on start: only a chat this Bot owns,
// only while it is still the Bot's foreground, and only with the value the
// record says was there, so a value the host wrote for itself stays.
export function dropBorrowedForeground(rt) {
  let dropped = false
  for (const id of Object.keys(rt.state?.bots ?? {})) {
    const bot = rt.botOf?.(id)
    const marker = bot?.flybotWorkspace?.steerForeground
    if (marker === undefined || marker === null || typeof marker !== 'object') continue
    const sessionId = bot.sessionId
    // No foreground left means the borrow cannot still be in force.
    if (typeof sessionId !== 'string' || !sessionId) {
      delete bot.flybotWorkspace.steerForeground
      dropped = true
      continue
    }
    // The marker names the chat it borrowed. A foreground that is something
    // else is the host's own: only the marker goes, never the value.
    if (marker.session !== sessionId || rt.chatOf(id) !== sessionId) {
      delete bot.flybotWorkspace.steerForeground
      dropped = true
      continue
    }
    if (!ownsPrivateChatPart(rt, id, sessionId) && !recordedPrivateChat(bot, sessionId)) continue
    if (marker.hadOwn) bot.sessionId = marker.previous
    else delete bot.sessionId
    delete bot.flybotWorkspace.steerForeground
    dropped = true
  }
  return dropped
}
