// Tray menu Bot summary & Retina icon rasterizer for the desktop shell.
// Kept free of Settings / heavy UI imports so cold start stays lean.
import { activityTime } from '../shared/conversation-order.js'
import { characterStandaloneSvg, fnv1a, lookOf, shapeId, shapeRevision } from './characters.js'
import { t } from './i18n.js'
import { waitsOf } from './inbox-summary.js'
import { lruGet, lruSet } from './lru.js'
import { currentPart } from './text.js'

const STATE_PRIORITY = { waiting: 3, working: 2, unread: 1, idle: 0 }
const ICON_CACHE_MAX = 64
const ICON_PNG_MAX = 16384
const iconCache = new Map()
const iconInflight = new Map()

function isMainBot(roster, id) {
  if (!roster || !id) return false
  if (roster.mainBotId === id) return true
  return Array.isArray(roster.mainBotIds) && roster.mainBotIds.includes(id)
}

/** Collect every Session id owned by a Bot (foreground parts + background/scheduled tasks). */
export function botSessionIds(bot) {
  if (!bot || typeof bot !== 'object') return []
  const ids = new Set()
  const add = (value) => { if (typeof value === 'string' && value !== '') ids.add(value) }
  add(currentPart(bot))
  if (Array.isArray(bot.parts)) {
    for (const part of bot.parts) add(part)
  }
  if (Array.isArray(bot.tasks)) {
    for (const task of bot.tasks) {
      if (!task || typeof task !== 'object') continue
      add(task.sessionId)
      if (Array.isArray(task.parts)) {
        for (const part of task.parts) add(part)
      }
      if (Array.isArray(task.segments)) {
        for (const seg of task.segments) add(typeof seg === 'string' ? seg : seg?.sessionId)
      }
    }
  }
  add(bot.sessionId ?? bot.id)
  return [...ids]
}

/**
 * Compact ordering key for Bots by recency so streaming updates to an already-top Bot
 * do not churn React renders or IPC serialization.
 */
export function botRecentOrderKey(roster, sessionsById) {
  const bots = Array.isArray(roster?.bots) ? roster.bots : []
  if (bots.length === 0) return ''
  const entries = bots.map((bot, index) => {
    let lastAt = activityTime(roster?.botTails?.[bot?.id]?.lastAt)
    for (const sid of botSessionIds(bot)) {
      const at = activityTime(sessionsById?.[sid]?.updatedAt)
      if (at > lastAt) lastAt = at
    }
    if (Array.isArray(bot?.tasks)) {
      for (const task of bot.tasks) {
        for (const stamp of [task?.updatedAt, task?.finishedAt, task?.startedAt]) {
          const at = activityTime(stamp)
          if (at > lastAt) lastAt = at
        }
      }
    }
    return { id: bot?.id ?? '', lastAt, main: isMainBot(roster, bot?.id), index }
  })
  entries.sort((a, b) => (b.lastAt - a.lastAt) || (Number(b.main) - Number(a.main)) || (a.index - b.index))
  return entries.map(entry => entry.id).join(',')
}

/** Compact summary key of active/waiting Bot ids from the work store. */
export function workSummaryKey(work) {
  const working = new Set()
  const waiting = new Set()
  if (work && typeof work === 'object') {
    for (const entries of Object.values(work.rooms ?? {})) {
      if (!Array.isArray(entries)) continue
      for (const entry of entries) {
        if (typeof entry?.botId === 'string' && entry.botId !== '') working.add(entry.botId)
      }
    }
    for (const [botId, entry] of Object.entries(work.bots ?? {})) {
      if (entry && botId !== '') working.add(botId)
    }
    for (const entry of Array.isArray(work.approvals) ? work.approvals : []) {
      if (typeof entry?.botId === 'string' && entry.botId !== '') {
        waiting.add(entry.botId)
      }
    }
  }
  const w = working.size > 0 ? [...working].sort().join(',') : ''
  const a = waiting.size > 0 ? [...waiting].sort().join(',') : ''
  return `${w}|${a}`
}

/**
 * Pick the most relevant Bots for the system tray menu: waiting/working/unread
 * first, then most recently active.
 */
export function selectTrayBots({
  roster,
  statuses,
  completions,
  work,
  updatedAtBySession,
  recencyRank,
  max = 6,
  maxActive = 8,
} = {}) {
  const bots = Array.isArray(roster?.bots) ? roster.bots : []
  if (bots.length === 0) return []

  const activeWork = new Set()
  const approvalWaiting = new Set()
  if (work && typeof work === 'object') {
    for (const entries of Object.values(work.rooms ?? {})) {
      if (!Array.isArray(entries)) continue
      for (const entry of entries) {
        if (typeof entry?.botId === 'string' && entry.botId !== '') activeWork.add(entry.botId)
      }
    }
    for (const [botId, entry] of Object.entries(work.bots ?? {})) {
      if (entry && botId !== '') activeWork.add(botId)
    }
    for (const entry of Array.isArray(work.approvals) ? work.approvals : []) {
      if (typeof entry?.botId === 'string' && entry.botId !== '') {
        approvalWaiting.add(entry.botId)
      }
    }
  }

  const ranked = []
  for (let index = 0; index < bots.length; index += 1) {
    const bot = bots[index]
    if (!bot || typeof bot.id !== 'string' || !bot.id) continue
    const main = isMainBot(roster, bot.id)
    if (bot.hidden === true && !main) continue
    const ownedIds = botSessionIds(bot)
    const waits = waitsOf(roster, { botId: bot.id })
    let pending = waits.any || approvalWaiting.has(bot.id)
    let working = activeWork.has(bot.id)
    let unread = false
    let lastAt = activityTime(roster?.botTails?.[bot.id]?.lastAt)

    // Task timestamps refine recency ordering, while live running/waiting status comes
    // strictly from live `statuses`, `work` (including readOnlyLiveOverlay), and `inbox`
    // so a stale static `task.status` snapshot never pins a finished task as active.
    if (Array.isArray(bot.tasks)) {
      for (const task of bot.tasks) {
        if (!task || typeof task !== 'object') continue
        for (const stamp of [task.updatedAt, task.finishedAt, task.startedAt]) {
          const at = activityTime(stamp)
          if (at > lastAt) lastAt = at
        }
      }
    }

    for (const sid of ownedIds) {
      const status = statuses?.get?.(sid)
      if (status?.pendingInteraction !== undefined) pending = true
      if (status?.running === true) working = true
      if (completions?.[sid] === true || status?.completionUnread === true) unread = true
      const at = activityTime(updatedAtBySession?.[sid])
      if (at > lastAt) lastAt = at
    }

    const state = pending ? 'waiting' : working ? 'working' : unread ? 'unread' : 'idle'
    const rank = recencyRank instanceof Map ? (recencyRank.get(bot.id) ?? Number.MAX_SAFE_INTEGER) : null
    ranked.push({
      id: bot.id,
      name: String(bot.name ?? '').trim() || bot.id,
      role: typeof bot.role === 'string' ? bot.role.trim() : '',
      state,
      lastAt,
      rank,
      main,
      index,
      look: lookOf(bot),
    })
  }

  ranked.sort((a, b) => {
    const byState = STATE_PRIORITY[b.state] - STATE_PRIORITY[a.state]
    if (byState !== 0) return byState
    if (a.rank !== null && b.rank !== null) {
      const byRank = a.rank - b.rank
      if (byRank !== 0) return byRank
    }
    const byTime = b.lastAt - a.lastAt
    if (byTime !== 0) return byTime
    return (Number(b.main) - Number(a.main)) || (a.index - b.index)
  })

  let activeCount = 0
  for (const item of ranked) {
    if (item.state !== 'idle') activeCount += 1
  }
  const limit = Math.min(maxActive, Math.max(max, activeCount))
  return ranked.slice(0, limit).map(({ id, name, role, state, look }) => ({
    id, name, role, state, look,
  }))
}

/** Standalone 100x100 SVG for a built-in Bot character with concrete hex fills (no CSS vars). */
export const botAvatarSvg = (shape, color, options) => characterStandaloneSvg(shape, color, options)

function shortFingerprint(text) {
  const h1 = fnv1a(text).toString(36)
  const mid = text.length > 64 ? text.slice(text.length >> 1, (text.length >> 1) + 64) : text
  const h2 = fnv1a(`${text.length}:${mid}:${text.slice(-32)}`).toString(36)
  return `${text.length}:${h1}:${h2}`
}

export function trayIconKey(look, { dark = false } = {}) {
  if (typeof look?.image === 'string' && look.image !== '') return `img:${shortFingerprint(look.image)}`
  return `char:${shapeRevision()}:${shapeId(look?.shape)}|${String(look?.color ?? '')}|${dark ? 1 : 0}`
}

export function cachedTrayBotIcon(look, options) {
  return lruGet(iconCache, trayIconKey(look, options))
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.decoding = 'async'
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('image load failed'))
    img.src = src
  })
}

function rasterizeToPng(img, { circular = false, side = 32, inset = 2 } = {}) {
  const canvas = document.createElement('canvas')
  canvas.width = side
  canvas.height = side
  const ctx = canvas.getContext('2d')
  if (!ctx) return undefined
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  if (circular) {
    const r = side / 2 - inset
    ctx.save()
    ctx.beginPath()
    ctx.arc(side / 2, side / 2, r, 0, Math.PI * 2)
    ctx.closePath()
    ctx.clip()
    const w = img.naturalWidth || img.width || side
    const h = img.naturalHeight || img.height || side
    const crop = Math.min(w, h)
    const draw = side - inset * 2
    ctx.drawImage(img, (w - crop) / 2, (h - crop) / 2, crop, crop, inset, inset, draw, draw)
    ctx.restore()
  } else {
    const draw = side - inset * 2
    ctx.drawImage(img, inset, inset, draw, draw)
  }
  return canvas.toDataURL('image/png')
}

/** Rasterize a Bot's look into a 36x36 Retina PNG data URL, cached across updates. */
export async function ensureTrayBotIcon(look, { dark = false } = {}) {
  const key = trayIconKey(look, { dark })
  const hit = lruGet(iconCache, key)
  if (hit !== undefined) return hit
  if (typeof document === 'undefined' || typeof Image === 'undefined') return undefined
  const pending = iconInflight.get(key)
  if (pending) return pending

  const isPhoto = typeof look?.image === 'string' && look.image !== ''
  const src = isPhoto
    ? look.image
    : `data:image/svg+xml;charset=utf-8,${encodeURIComponent(botAvatarSvg(look?.shape, look?.color, { dark, size: 36 }))}`

  const promise = loadImage(src).then((img) => {
    let png = rasterizeToPng(img, { circular: isPhoto, side: 36, inset: 1 })
    if (typeof png === 'string' && png.length > ICON_PNG_MAX) {
      png = rasterizeToPng(img, { circular: isPhoto, side: 24, inset: 1 })
    }
    if (typeof png === 'string' && png.startsWith('data:image/png;base64,') && png.length <= ICON_PNG_MAX) {
      lruSet(iconCache, key, png, ICON_CACHE_MAX)
      return png
    }
    return undefined
  }).catch(() => undefined).finally(() => {
    iconInflight.delete(key)
  })

  iconInflight.set(key, promise)
  return promise
}

/** Localized tray menu labels from the active UI language. */
export function trayLabels() {
  return {
    recentBots: t('Recent Bots'),
    working: t('Working'),
    waiting: t('Waiting for you'),
    unread: t('Unread activity'),
    open: t('Open DS Bot'),
    reloadTeam: t('Reload team view'),
    settings: t('Settings…'),
    quit: t('Quit DS Bot'),
    stopAll: t('Stop all'),
  }
}
