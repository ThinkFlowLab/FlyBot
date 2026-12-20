// Per-session controls, queue management, slash/skill/file discovery, and DSH
// user-questions/plan-review bridging for DS Bot's own desktop window over `/api/bot`.
// The `user-questions/request` bridge prepends like `approvals.js`, but claims a request
// ONLY when running under DS Bot's own desktop app (`DS_BOT_APP=1` / `config.ownWindow`)
// with a local window connected (`rt.hasLocalFeedClient()`). In DSH Web/Desktop plugin
// mode, headless hosts, or when no window is connected, it passes requests through
// untouched so DSH's own providers and `NO_PROVIDER` semantics remain unchanged.
import { randomUUID } from 'node:crypto'
import { readdir, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { serviceOf } from './services.js'
import { splitRef } from './text.js'
import { windowError } from './session-follow.js'

const SESSION_ID = /^[\w-]{1,128}$/
const LIST_FILES_SKIP_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', 'build', '.cache', '__pycache__'])
const LIST_FILES_MAX_RESULTS = 200
const LIST_FILES_MAX_WALKED = 4000
const LIST_FILES_BATCH_SIZE = 16

function withinRootDir(target, root) {
  const rel = relative(root, target)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

async function defaultProtectedCheck(rt, target) {
  if (typeof rt.isProtectedData === 'function') return await rt.isProtectedData(target)
  if (typeof rt.inData === 'function') return await rt.inData(target)
  return false
}

async function passiveSessionCwd(ctx, sessionId, signal) {
  if (typeof ctx.sessionController?.list === 'function') {
    try {
      const listed = await ctx.sessionController.list({}, signal)
      const items = Array.isArray(listed?.items) ? listed.items : (Array.isArray(listed) ? listed : [])
      for (const item of items) {
        const id = item?.sessionId ?? item?.id
        if (id === sessionId && typeof item?.cwd === 'string' && item.cwd.trim() !== '') {
          return item.cwd
        }
      }
      return undefined
    } catch { /* fall back to persistence list */ }
  }
  const persistence = ctx.get?.('sessionPersistence')
  if (typeof persistence?.list === 'function') {
    try {
      const snaps = await persistence.list({ signal })
      for (const snap of snaps ?? []) {
        if (snap?.header?.id === sessionId && typeof snap?.header?.cwd === 'string' && snap.header.cwd.trim() !== '') {
          return snap.header.cwd
        }
      }
    } catch { /* ignore */ }
  }
  return undefined
}

async function resolveClassicSessionRoot(rt, ctx, sessionId, liveAgent, signal) {
  const live = ctx.sessions?.get?.(sessionId) ?? liveAgent?.session
  let raw = live !== undefined ? (rt.sessionFolder?.(live) ?? (typeof live.cwd === 'string' ? live.cwd : undefined)) : undefined
  if (raw === undefined) {
    raw = await passiveSessionCwd(ctx, sessionId, signal)
  }
  if (typeof raw !== 'string' || raw.trim() === '') {
    // Never fall back to the team workspace for a cold Classic session whose
    // workspace could not be recovered passively; live sessions fall back to
    // resolveSafeSessionRoot only as a protected-data filter bound.
    return liveAgent !== undefined ? await resolveSafeSessionRoot(rt, ctx, sessionId) : null
  }
  const realRoot = typeof rt.real === 'function' ? await rt.real(raw) : await realpath(raw)
  if (await defaultProtectedCheck(rt, realRoot)) return null
  if (typeof rt.isFolder === 'function' && !(await rt.isFolder(realRoot))) return null
  return realRoot
}

async function resolveSafeSessionRoot(rt, ctx, sessionId) {
  if (typeof rt.resolveWorkspaceRoot === 'function') {
    return await rt.resolveWorkspaceRoot(sessionId)
  }
  const live = ctx.sessions?.get?.(sessionId)
  const raw = (live !== undefined ? rt.sessionFolder?.(live) : undefined)
    ?? (rt.roomOf?.(sessionId) ? (rt.workDirOf?.({ roomId: rt.roomOf(sessionId).id }) ?? rt.teamFolder?.()) : undefined)
    ?? (rt.botOf?.(sessionId) ? (rt.workDirOf?.({ botId: rt.botOf(sessionId).id }) ?? rt.teamFolder?.()) : undefined)
    ?? rt.teamFolder?.()
    ?? (typeof rt.defaultTeamFolder === 'function' ? resolve(rt.defaultTeamFolder()) : undefined)
  if (!raw) return null
  const realRoot = typeof rt.real === 'function' ? await rt.real(raw) : await realpath(raw)
  if (await defaultProtectedCheck(rt, realRoot)) return null
  return realRoot
}

async function resolveSafeSessionRoots(rt, ctx, sessionId) {
  if (typeof rt.resolveWorkspaceRoots === 'function') {
    const roots = await rt.resolveWorkspaceRoots(sessionId)
    return Array.isArray(roots) ? roots : []
  }
  const single = await resolveSafeSessionRoot(rt, ctx, sessionId)
  return single === null ? [] : [{ path: single, name: '', primary: true }]
}

async function listSafeWorkspaceFiles(rt, realRoot, query, signal, {
  maxResults = LIST_FILES_MAX_RESULTS,
  maxWalked = LIST_FILES_MAX_WALKED,
  absolutePrefix = '',
  matchPrefix = '',
} = {}) {
  const needle = query.trim().toLowerCase().replaceAll('\\', '/')
  const wantDot = needle.startsWith('.') || needle.includes('/.')
  const matches = []
  const visitedDirs = new Set([realRoot])
  const queue = [{ dir: realRoot, relPrefix: '' }]
  let walked = 0
  const normAbs = absolutePrefix ? absolutePrefix.split(sep).join('/').replace(/\/+$/, '') : ''
  const normMatchPrefix = matchPrefix ? `${matchPrefix.toLowerCase().replace(/\/+$/, '')}/` : ''

  while (queue.length > 0 && walked < maxWalked && matches.length < maxResults) {
    if (signal?.aborted) break
    const { dir, relPrefix } = queue.shift()
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (let offset = 0; offset < entries.length; offset += LIST_FILES_BATCH_SIZE) {
      if (signal?.aborted || walked >= maxWalked || matches.length >= maxResults) break
      const batch = entries.slice(offset, offset + LIST_FILES_BATCH_SIZE)
      const resolvedBatch = await Promise.all(batch.map(async (entry) => {
        const name = entry.name
        if (!wantDot && name.startsWith('.')) return null
        if (entry.isDirectory() && LIST_FILES_SKIP_DIRS.has(name)) return null
        const full = join(dir, name)
        let realEntry
        try {
          realEntry = await realpath(full)
        } catch {
          return null
        }
        if (!withinRootDir(realEntry, realRoot)) return null
        if (await defaultProtectedCheck(rt, realEntry)) return null
        const rel = relPrefix ? `${relPrefix}/${name}` : name
        const isDir = entry.isDirectory()
        const isFile = entry.isFile()
        if (!isDir && !isFile && !entry.isSymbolicLink()) return null
        if (entry.isSymbolicLink()) {
          // Skip directory symlinks to prevent cycles and cross-tree leaks.
          if (visitedDirs.has(realEntry)) return null
        }
        return { rel, isDir, realEntry }
      }))
      for (const item of resolvedBatch) {
        if (!item) continue
        walked += 1
        const relLower = item.rel.toLowerCase()
        const fullOut = normAbs ? `${normAbs}/${item.rel}` : item.rel
        const matched = needle === ''
          || relLower.includes(needle)
          || (normMatchPrefix !== '' && `${normMatchPrefix}${relLower}`.includes(needle))
          || (normAbs !== '' && fullOut.toLowerCase().includes(needle))
        if (matched) {
          matches.push({ path: fullOut, kind: item.isDir ? 'directory' : 'file', realPath: item.realEntry })
          if (matches.length >= maxResults) break
        }
        if (item.isDir && !visitedDirs.has(item.realEntry)) {
          visitedDirs.add(item.realEntry)
          queue.push({ dir: item.realEntry, relPrefix: item.rel })
        }
      }
    }
  }
  return matches
}
const OWN_QUEUE_KINDS = new Set(['user', 'schedule', 'user-question-reply'])
const CONTROL_EVENTS = new Set([
  'agent/inbox/spliced',
  'plan/mode',
  'command/run',
  'command/done',
  'permission/preset',
  'model/select',
  'todo/write',
  'goal/change',
])

// First-party DSH command identities & localized Chinese aliases (mirrors `@deepseek-ai/dsh-commands/builtin`).
const BUILTIN_DEFINITION_NAMES = Object.freeze({
  '@deepseek-ai/dsh-command-goal': 'goal',
  '@deepseek-ai/dsh-plan-mode': 'plan',
  '@deepseek-ai/dsh-command-feedback': 'feedback',
  '@deepseek-ai/dsh-command-compact': 'compact',
  '@deepseek-ai/dsh-permission-presets': 'permission',
  '@deepseek-ai/dsh-session-log-export': 'export',
})
const BUILTIN_COMMAND_ALIASES = Object.freeze({
  goal: Object.freeze(['目标']),
  plan: Object.freeze(['计划']),
  feedback: Object.freeze(['反馈']),
  compact: Object.freeze(['压缩']),
  permission: Object.freeze(['权限']),
  export: Object.freeze(['导出']),
})

function aliasesOfDescriptor(item) {
  if (!item || typeof item !== 'object') return []
  const out = new Set()
  if (Array.isArray(item.aliases)) {
    for (const alias of item.aliases) {
      if (typeof alias === 'string' && alias.trim() !== '') out.add(alias.trim())
    }
  }
  const builtinName = (typeof item.definitionId === 'string' ? BUILTIN_DEFINITION_NAMES[item.definitionId] : undefined)
    ?? (item.definitionId === undefined && typeof item.name === 'string' && Object.hasOwn(BUILTIN_COMMAND_ALIASES, item.name) ? item.name : undefined)
  if (builtinName !== undefined) {
    for (const alias of BUILTIN_COMMAND_ALIASES[builtinName] ?? []) out.add(alias)
  }
  return [...out]
}

function canonicalizeCommandLine(line, descriptors) {
  const match = /^\/([^\s]+)/u.exec(line)
  if (!match?.[1]) return line
  const rawToken = match[1]
  const list = Array.isArray(descriptors) ? descriptors : []
  if (list.some(item => item?.name === rawToken)) return line
  const lower = rawToken.toLowerCase()
  const exactCi = list.find(item => typeof item?.name === 'string' && item.name.toLowerCase() === lower)
  if (exactCi) return `/${exactCi.name}${line.slice(match[0].length)}`
  const byAlias = list.find(item => aliasesOfDescriptor(item).some(alias => alias.toLowerCase() === lower))
  if (byAlias?.name) return `/${byAlias.name}${line.slice(match[0].length)}`
  return line
}

function normalizeTodos(raw) {
  if (!Array.isArray(raw)) return null
  const items = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || typeof item.content !== 'string') continue
    const status = item.status === 'completed' || item.status === 'in_progress' ? item.status : 'pending'
    items.push({ content: item.content, status })
  }
  return items
}

function normalizeGoalView(liveGoal, projGoal) {
  const src = liveGoal && typeof liveGoal === 'object'
    ? liveGoal
    : (projGoal?.goal && typeof projGoal.goal === 'object'
      ? {
        ...projGoal.goal,
        roundsStarted: projGoal.roundsStarted ?? 0,
        createdAt: projGoal.createdAt ?? 0,
        updatedAt: projGoal.updatedAt ?? 0,
        activation: 'disarmed',
      }
      : null)
  if (!src || typeof src.objective !== 'string' || typeof src.phase !== 'string') return null
  return {
    ...(typeof src.id === 'string' ? { id: src.id } : {}),
    ...(Number.isSafeInteger(src.revision) ? { revision: src.revision } : {}),
    objective: src.objective,
    phase: src.phase,
    ...(src.blockedReason && typeof src.blockedReason === 'object' ? { blockedReason: { ...src.blockedReason } } : {}),
    ...(Number.isSafeInteger(src.roundsStarted) ? { roundsStarted: src.roundsStarted } : {}),
    ...(Number.isSafeInteger(src.maxGoalRounds) ? { maxGoalRounds: src.maxGoalRounds } : {}),
    ...(typeof src.activation === 'string' ? { activation: src.activation } : {}),
  }
}

function normalizeContextPressure(raw) {
  if (!raw || typeof raw !== 'object') return null
  const contextWindow = Number.isSafeInteger(raw.contextWindow) && raw.contextWindow > 0 ? raw.contextWindow : undefined
  const pressureTokens = Number.isSafeInteger(raw.pressureTokens) && raw.pressureTokens >= 0 ? raw.pressureTokens : undefined
  const projectedTokens = Number.isSafeInteger(raw.projectedTokens) && raw.projectedTokens >= 0 ? raw.projectedTokens : undefined
  if (contextWindow === undefined && pressureTokens === undefined && projectedTokens === undefined) return null
  return {
    ...(pressureTokens !== undefined ? { pressureTokens } : {}),
    ...(projectedTokens !== undefined ? { projectedTokens } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
  }
}

function normalizeContextBreakdown(raw) {
  if (!raw || typeof raw !== 'object') return null
  const systemTokens = Number.isSafeInteger(raw.systemTokens) && raw.systemTokens >= 0 ? raw.systemTokens : undefined
  const toolsTokens = Number.isSafeInteger(raw.toolsTokens) && raw.toolsTokens >= 0 ? raw.toolsTokens : undefined
  const messageTokens = Number.isSafeInteger(raw.messageTokens) && raw.messageTokens >= 0 ? raw.messageTokens : undefined
  if (systemTokens === undefined && toolsTokens === undefined && messageTokens === undefined) return null
  return {
    systemTokens: systemTokens ?? 0,
    toolsTokens: toolsTokens ?? 0,
    messageTokens: messageTokens ?? 0,
  }
}

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const notFound = message => Object.assign(new Error(message), { code: 'bot/not-found' })
const refused = message => Object.assign(new Error(message), { code: 'bot/refused' })
const stale = message => Object.assign(new Error(message), { code: 'bot/stale' })
const userQuestionError = (message, code) => Object.assign(new Error(message), { name: 'UserQuestionError', code })

function requireSessionId(raw) {
  const id = typeof raw === 'string' ? raw.trim() : ''
  if (!SESSION_ID.test(id)) throw invalid('A Session id is required')
  return id
}

function serializeContent(content) {
  if (!Array.isArray(content)) return []
  const out = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') {
      out.push({ type: 'text', text: block.text })
    } else if ((block.type === 'image' || block.type === 'file') && block.attachment !== undefined) {
      out.push({ type: block.type, attachment: block.attachment })
    }
  }
  return out
}

function serializeSource(source) {
  if (!source || typeof source !== 'object') return { kind: 'unknown' }
  return {
    kind: typeof source.kind === 'string' ? source.kind : 'unknown',
    ...(typeof source.rpcId === 'string' ? { rpcId: source.rpcId } : {}),
    ...(typeof source.callId === 'string' ? { callId: source.callId } : {}),
  }
}

function serializeQueueRows(nextTurn, project = message => message) {
  if (!Array.isArray(nextTurn) || nextTurn.length === 0) return []
  const out = []
  for (const queued of nextTurn) {
    if (!queued || typeof queued !== 'object' || typeof queued.id !== 'string') continue
    if (!OWN_QUEUE_KINDS.has(queued.source?.kind)) continue
    const message = project(queued)
    out.push({
      id: message.id,
      content: serializeContent(message.content),
      source: serializeSource(message.source),
    })
  }
  return out
}

function normalizeQuestionItem(item) {
  if (!item || typeof item !== 'object') return null
  const id = typeof item.id === 'string' ? item.id : ''
  const question = typeof item.question === 'string' ? item.question : ''
  if (id === '' || question === '') return null
  const options = Array.isArray(item.options)
    ? item.options
      .filter(opt => opt && typeof opt.label === 'string')
      .map(opt => ({
        label: opt.label,
        ...(typeof opt.description === 'string' && opt.description !== '' ? { description: opt.description } : {}),
      }))
    : undefined
  const intent = item.intent && typeof item.intent === 'object' ? { ...item.intent } : undefined
  return {
    id,
    question,
    ...(typeof item.header === 'string' && item.header !== '' ? { header: item.header } : {}),
    ...(typeof item.detail === 'string' ? { detail: item.detail } : {}),
    ...(options !== undefined && options.length > 0 ? { options } : {}),
    ...(item.multiSelect === true ? { multiSelect: true } : {}),
    ...(intent !== undefined ? { intent } : {}),
  }
}

function kindOfQuestions(questions) {
  return questions.length === 1 && questions[0]?.intent?.kind === 'plan-review' ? 'plan-review' : 'question'
}

function normalizeAnswers(rawAnswers, questions) {
  if (!Array.isArray(rawAnswers)) throw invalid('Answers must be a list')
  const expected = new Set(questions.map(item => item.id))
  const seen = new Set()
  const out = []
  for (const item of rawAnswers) {
    if (!item || typeof item !== 'object') throw invalid('Invalid answer item')
    const id = typeof item.id === 'string' ? item.id : ''
    if (!expected.has(id) || seen.has(id)) throw invalid('Answers must match each question once')
    seen.add(id)
    const selected = Array.isArray(item.selected) ? item.selected.map(String) : []
    const custom = typeof item.custom === 'string' ? item.custom.trim() : ''
    out.push({
      id,
      selected,
      ...(custom !== '' ? { custom } : {}),
    })
  }
  if (seen.size !== expected.size) throw invalid('Answers must match each question once')
  return out
}

export function install(rt) {
  const { ctx } = rt
  /** @type {Map<string, { id: string, sessionId: string, callId?: string, kind: 'question' | 'plan-review', timed: boolean, deadlineAt?: number, questions: object[], at: number, resolve: (value: object) => void, reject: (error: Error) => void, releaseWindow: () => void }>} */
  const pendingQuestions = new Map()
  // Persisted `continued` questions observed on cold sessions (via `readControls`),
  // cleared as soon as the session wakes or its projection settles them.
  /** @type {Map<string, object[]>} */
  const observedColdQuestions = new Map()

  const notify = () => { rt.notifyLive?.() }

  const isOwnedClassic = sessionId => rt.agentOf?.(sessionId) !== undefined
  const isForegroundBotSession = (sessionId) => {
    const botId = rt.chatOwners?.get?.(sessionId)
    return botId !== undefined
      && (typeof rt.chatOf !== 'function' || rt.chatOf(botId) === sessionId)
      && !rt.groupOwners?.has?.(sessionId)
      && !rt.taskOwners?.has?.(sessionId)
      && !rt.pastOwners?.has?.(sessionId)
  }
  // Only Classic Agent sessions and active foreground Bot chats render `ClassicQuestionDock`
  // / `ClassicPlanReviewDock` in `app/ui/src/chat.js`. Group rooms, group member sessions,
  // background tasks, and retired past segments have no dock and must pass through to `next()`.
  const isDrawableQuestionSession = sessionId => isOwnedClassic(sessionId) || isForegroundBotSession(sessionId)
  const isOwnedSession = sessionId => isOwnedClassic(sessionId)
    || rt.selfOf?.(sessionId) !== undefined
    || rt.chatOwners?.has?.(sessionId) === true
    || rt.roomOf?.(sessionId) !== undefined
    || rt.botOf?.(sessionId) !== undefined

  const isDesktopApp = () => rt.config?.ownWindow === true || process.env.DS_BOT_APP === '1'
  const ownWindowActive = () => isDesktopApp() && rt.hasLocalFeedClient?.() === true

  const writeCheck = () => {
    const reason = rt.readOnly?.()
    if (reason !== undefined) throw Object.assign(new Error(reason), { code: 'bot/read-only' })
  }

  // Answerer bridge for DSH `user-questions/request` (`ask_user_question` and `exit_plan_mode`
  // plan review). Claims a request ONLY when DS Bot's own desktop window is running and
  // connected to this Host and the target session can render a question dock; in DSH Web/Desktop
  // plugin mode, headless DSH, non-drawable sessions (groups/tasks/past segments), or with no
  // window connected, passes through to `next()` untouched (preserving `NO_PROVIDER`).
  ctx.on?.('user-questions/request', async (request, next) => {
    const rawQuestions = Array.isArray(request?.questions) ? request.questions : []
    // Leave computer-use consent (`cua-*`) and approval-intent questions to `computer/index.js` and DSH.
    if (rawQuestions.some(q => q?.id?.startsWith?.('cua-') || q?.intent?.kind === 'approval')) {
      return await next()
    }
    if (!ownWindowActive()) return await next()
    const agent = request?.agent
    const sessionId = agent?.session?.id ?? agent?.id
    if (typeof sessionId !== 'string' || sessionId === '') return await next()
    await rt.load()
    if (!isDrawableQuestionSession(sessionId)) return await next()
    if (!ownWindowActive()) return await next()
    if (request.signal?.aborted) {
      throw userQuestionError('ask_user_question was aborted before the user answered', 'ASK_ABORTED')
    }
    const questions = rawQuestions.map(normalizeQuestionItem).filter(Boolean)
    if (questions.length === 0) {
      throw userQuestionError('ask_user_question requires at least one question', 'EMPTY_QUESTIONS')
    }
    const id = randomUUID()
    const callId = request.wait?.callId ?? questions[0]?.intent?.callId
    const isTimed = request.wait?.timed === true && typeof request.wait?.callId === 'string' && request.wait.callId !== ''
    const original = request.signal
    const linked = new AbortController()
    let waitAbort
    let windowAttached = false
    return await new Promise((resolve, reject) => {
      let settled = false
      let waitTimer
      const cleanup = () => {
        clearTimeout(waitTimer)
        waitTimer = undefined
        original?.removeEventListener?.('abort', onAbort)
        if (request.signal === linked.signal) request.signal = original
        waitAbort?.abort()
        waitAbort = undefined
        windowAttached = false
      }
      const finish = (cb) => {
        if (settled) return false
        settled = true
        pendingQuestions.delete(id)
        cleanup()
        linked.abort()
        notify()
        cb()
        return true
      }
      const onAbort = () => {
        finish(() => reject(userQuestionError('ask_user_question was aborted before the user answered', 'ASK_ABORTED')))
      }
      const armTimer = (ms) => {
        clearTimeout(waitTimer)
        waitTimer = undefined
        if (!Number.isFinite(ms) || ms < 0) return
        entry.remainingMs = ms
        if (entry.held) {
          delete entry.deadlineAt
          notify()
          return
        }
        entry.deadlineAt = Date.now() + ms
        notify()
        waitTimer = setTimeout(() => {
          finish(() => reject(userQuestionError('ask_user_question timed out before the user answered', 'ASK_TIMED_OUT')))
        }, ms)
        waitTimer.unref?.()
      }
      const setHeld = (nextHeld) => {
        if (settled || !isTimed) return false
        const held = nextHeld !== false
        if (entry.held === held) return true
        if (held) {
          if (Number.isFinite(entry.deadlineAt)) {
            entry.remainingMs = Math.max(0, entry.deadlineAt - Date.now())
          }
          clearTimeout(waitTimer)
          waitTimer = undefined
          delete entry.deadlineAt
          entry.held = true
          notify()
          return true
        }
        entry.held = false
        if (Number.isFinite(entry.remainingMs)) armTimer(entry.remainingMs)
        else notify()
        return true
      }
      const userQuestions = serviceOf(ctx, 'userQuestions')
      const attachWindow = () => {
        if (settled || !isTimed || windowAttached || typeof userQuestions?.attachWait !== 'function') return
        windowAttached = true
        const localAbort = new AbortController()
        waitAbort = localAbort
        void (async () => {
          try {
            for await (const frame of userQuestions.attachWait(agent, request.wait.callId, localAbort.signal)) {
              if (settled || localAbort.signal.aborted) break
              const remainingMs = Number(frame?.remainingMs)
              if (Number.isFinite(remainingMs) && remainingMs >= 0) {
                armTimer(remainingMs)
              }
            }
          } catch {
            // Wait closed or aborted; original signal / settlement handles completion.
          }
        })()
      }
      const entry = {
        id,
        sessionId,
        ...(typeof callId === 'string' && callId !== '' ? { callId } : {}),
        kind: kindOfQuestions(questions),
        timed: isTimed,
        held: false,
        questions,
        at: Date.now(),
        resolve: value => finish(() => resolve(value)),
        reject: err => finish(() => reject(err)),
        setHeld,
        attachWindow,
        releaseWindow: () => {
          // When the local desktop window disconnects, release the timed-wait claim so the Host
          // resumes its unattended timer and clear any stale countdown, or reject non-timed
          // questions with NO_PROVIDER so no turn hangs waiting for a closed window.
          waitAbort?.abort()
          waitAbort = undefined
          windowAttached = false
          clearTimeout(waitTimer)
          waitTimer = undefined
          if (!isTimed) {
            finish(() => reject(userQuestionError('no user-questions answerer accepted the request', 'NO_PROVIDER')))
          } else if (entry.deadlineAt !== undefined) {
            delete entry.deadlineAt
            notify()
          }
        },
      }
      pendingQuestions.set(id, entry)
      original?.addEventListener?.('abort', onAbort, { once: true })
      notify()
      if (original?.aborted) { onAbort(); return }

      // For timed questions (`askTimed`), attach a foreground wait claim via `ctx.userQuestions.attachWait`
      // so the Host pauses its unattended fallback timer while the desktop window shows the card and
      // sends us the authoritative remaining duration.
      attachWindow()

      request.signal = linked.signal
      Promise.resolve().then(next).then(
        (value) => { finish(() => resolve(value)) },
        (error) => {
          if (settled || error?.code === 'NO_PROVIDER') return
          finish(() => reject(error))
        },
      )
    })
  }, { prepend: true })

  const onLocalFeedLost = () => {
    for (const entry of Array.from(pendingQuestions.values())) {
      entry.releaseWindow()
    }
  }

  const onLocalFeedConnected = () => {
    for (const entry of Array.from(pendingQuestions.values())) {
      entry.attachWindow?.()
    }
  }

  ctx.on?.('session/event', (session, event) => {
    if (!session?.id || !CONTROL_EVENTS.has(event?.type)) return
    if (isOwnedSession(session.id)) notify()
  })

  ctx.on?.('goal/activation-changed', (payload) => {
    if (payload?.sessionId && isOwnedSession(payload.sessionId)) notify()
  })

  const PROJECTION_KEYS = new Set([
    'inbox',
    'plan',
    'permissions',
    'modelSelection',
    'userQuestions',
    'todos',
    'goal',
    'contextPressure',
    'contextBreakdown',
  ])
  const offProjections = serviceOf(ctx, 'sessionProjections')?.onEventChanged?.((session, changes) => {
    if (!session?.id || !isOwnedSession(session.id) || !changes || typeof changes !== 'object') return
    const keys = Array.isArray(changes) ? changes.map(entry => entry?.key) : Object.keys(changes)
    if (keys.includes('userQuestions')) observedColdQuestions.delete(session.id)
    if (keys.some(key => PROJECTION_KEYS.has(key))) notify()
  })

  function continuedQuestionsFromValues(sessionId, values, inboxOverride) {
    const active = values?.userQuestions?.active
    if (!Array.isArray(active) || active.length === 0) return []
    const inbox = inboxOverride ?? values?.inbox
    const queuedCalls = new Set()
    for (const msg of [...(inbox?.['next-step'] ?? []), ...(inbox?.['next-turn'] ?? [])]) {
      if (msg?.source?.kind === 'user-question-reply' && typeof msg.source.callId === 'string') {
        queuedCalls.add(msg.source.callId)
      }
    }
    const blockingCalls = new Set(
      [...pendingQuestions.values()]
        .filter(item => item.sessionId === sessionId && item.callId)
        .map(item => item.callId),
    )
    const out = []
    for (const row of active) {
      if (row?.state !== 'continued' || typeof row.callId !== 'string') continue
      if (queuedCalls.has(row.callId) || blockingCalls.has(row.callId)) continue
      const questions = (Array.isArray(row.questions) ? row.questions : []).map(normalizeQuestionItem).filter(Boolean)
      if (questions.length === 0) continue
      out.push({
        id: `continued:${row.callId}`,
        sessionId,
        callId: row.callId,
        kind: kindOfQuestions(questions),
        mode: 'continued',
        questions,
        at: Number.isFinite(row.at) ? row.at : 0,
      })
    }
    return out
  }

  function continuedQuestionsFor(agent, inboxOverride) {
    const projections = serviceOf(ctx, 'sessionProjections')
    if (projections === undefined || agent?.session === undefined) return []
    let values
    try {
      values = projections.snapshot(agent.session, ['userQuestions', 'inbox']).values
    } catch {
      return []
    }
    return continuedQuestionsFromValues(agent.session.id, values, inboxOverride)
  }

  function userQuestionsView() {
    const list = []
    const seenKeys = new Set()
    for (const entry of pendingQuestions.values()) {
      seenKeys.add(`${entry.sessionId}:${entry.callId ?? entry.id}`)
      list.push({
        id: entry.id,
        sessionId: entry.sessionId,
        ...(entry.callId !== undefined ? { callId: entry.callId } : {}),
        kind: entry.kind,
        mode: 'blocking',
        ...(entry.timed ? { timed: true } : {}),
        ...(entry.held ? { held: true } : {}),
        ...(entry.held && Number.isFinite(entry.remainingMs) ? { remainingMs: entry.remainingMs } : {}),
        ...(entry.deadlineAt !== undefined ? { deadlineAt: entry.deadlineAt } : {}),
        questions: entry.questions,
        at: entry.at,
      })
    }
    const seenSessions = new Set()
    const agents = serviceOf(ctx, 'agents')?.list?.() ?? []
    for (const agent of agents) {
      if (!agent?.session?.id || !isDrawableQuestionSession(agent.session.id)) continue
      seenSessions.add(agent.session.id)
      observedColdQuestions.delete(agent.session.id)
      for (const item of continuedQuestionsFor(agent)) {
        const key = `${item.sessionId}:${item.callId}`
        if (!seenKeys.has(key)) { seenKeys.add(key); list.push(item) }
      }
    }
    // Retained non-live sessions with durable `userQuestions` projection state.
    const projections = serviceOf(ctx, 'sessionProjections')
    const sessions = serviceOf(ctx, 'sessions')?.list?.() ?? []
    if (projections !== undefined) {
      for (const session of sessions) {
        if (!session?.id || seenSessions.has(session.id) || !isDrawableQuestionSession(session.id)) continue
        seenSessions.add(session.id)
        try {
          const values = projections.snapshot(session, ['userQuestions', 'inbox']).values
          for (const item of continuedQuestionsFromValues(session.id, values)) {
            const key = `${item.sessionId}:${item.callId}`
            if (!seenKeys.has(key)) { seenKeys.add(key); list.push(item) }
          }
        } catch { /* ignore unreadable projections */ }
      }
    }
    // Cold sessions already observed via `readControls` (`observeSession`) after a Host restart.
    for (const [sid, items] of observedColdQuestions.entries()) {
      if (seenSessions.has(sid) || !isDrawableQuestionSession(sid)) {
        if (!isDrawableQuestionSession(sid)) observedColdQuestions.delete(sid)
        continue
      }
      for (const item of items) {
        const key = `${item.sessionId}:${item.callId}`
        if (!seenKeys.has(key)) { seenKeys.add(key); list.push(item) }
      }
    }
    return list
  }

  const queueView = (id, nextTurn) => serializeQueueRows(nextTurn, message => rt.projectPendingMessage(id, message))

  function sessionQueuesView() {
    const queues = {}
    const seen = new Set()
    const agents = serviceOf(ctx, 'agents')?.list?.() ?? []
    for (const agent of agents) {
      const id = agent?.session?.id ?? agent?.id
      if (!id || !isOwnedSession(id)) continue
      seen.add(id)
      const rows = queueView(id, agent.inbox?.nextTurn)
      if (rows.length > 0) queues[id] = rows
    }
    // Check retained non-live sessions with pending durable inbox entries if projections are available.
    const projections = serviceOf(ctx, 'sessionProjections')
    const sessions = serviceOf(ctx, 'sessions')?.list?.() ?? []
    if (projections !== undefined) {
      for (const session of sessions) {
        if (!session?.id || seen.has(session.id) || !isOwnedSession(session.id)) continue
        try {
          const inbox = projections.snapshot(session, ['inbox']).values?.inbox
          const rows = queueView(session.id, inbox?.['next-turn'])
          if (rows.length > 0) queues[session.id] = rows
        } catch { /* ignore unreadable projections */ }
      }
    }
    return queues
  }

  function isPlanAvailable(liveAgent, projValues) {
    if (projValues?.plan?.active === true || projValues?.plan?.pending === true) return true
    if (serviceOf(ctx, 'planMode') !== undefined) return true
    const commands = serviceOf(ctx, 'commands')
    const presets = serviceOf(ctx, 'agentPresets')
    if (liveAgent !== undefined) {
      if (presets?.serviceFor?.(liveAgent, 'planMode') !== undefined) return true
      if (typeof commands?.list === 'function' && commands.list(liveAgent).some(cmd => cmd?.name === 'plan')) return true
      return false
    }
    // Cold session: inspect its recorded or default preset composition without waking the Agent.
    const presetId = (typeof projValues?.agentPreset === 'string' && projValues.agentPreset !== '' ? projValues.agentPreset : null)
      ?? presets?.defaultId
    if (presetId && typeof presets?.inspectCompositions === 'function') {
      try {
        const compositions = presets.inspectCompositions()
        if (Array.isArray(compositions) && compositions.some(comp => comp?.id === presetId
          && Array.isArray(comp.modules) && comp.modules.some(mod => mod?.moduleName === '@deepseek-ai/dsh-plan-mode'))) {
          return true
        }
      } catch { /* ignore unavailable composition inventory */ }
    }
    if (typeof commands?.list === 'function' && commands.list(undefined).some(cmd => cmd?.name === 'plan')) return true
    return false
  }

  async function readControls(sessionId, signal) {
    await rt.load()
    if (!isOwnedSession(sessionId)) throw notFound('Unknown session')
    const liveAgent = serviceOf(ctx, 'agents')?.get?.(sessionId)
    let projValues = {}
    if (liveAgent?.session !== undefined) {
      observedColdQuestions.delete(sessionId)
      const projections = serviceOf(ctx, 'sessionProjections')
      if (typeof projections?.snapshot === 'function') {
        const requested = ['modelSelection', 'permissions', 'plan', 'inbox', 'userQuestions', 'agentPreset', 'todos', 'goal', 'contextPressure', 'contextBreakdown']
        try {
          projValues = projections.snapshot(liveAgent.session, requested)?.values ?? {}
        } catch {
          try {
            projValues = projections.snapshot(liveAgent.session, ['modelSelection', 'permissions', 'plan', 'inbox', 'userQuestions', 'agentPreset'])?.values ?? {}
          } catch {
            projValues = {}
          }
          for (const extraKey of ['todos', 'goal', 'contextPressure', 'contextBreakdown']) {
            try {
              const single = projections.snapshot(liveAgent.session, [extraKey])?.values
              if (single && extraKey in single) projValues = { ...projValues, [extraKey]: single[extraKey] }
            } catch { /* projection unit not mounted on this host */ }
          }
        }
      }
    } else if (typeof serviceOf(ctx, 'sessionQuery')?.observeSession === 'function') {
      try {
        const obs = await serviceOf(ctx, 'sessionQuery').observeSession(sessionId, signal ? { signal } : undefined)
        try {
          projValues = obs?.projections?.values ?? {}
        } finally {
          obs?.[Symbol.dispose]?.()
        }
      } catch (error) {
        if (error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND') throw notFound(`Session "${sessionId}" not found`)
      }
    }

    // Model & reasoning effort for the session.
    const liveSel = liveAgent?.model?.current?.()
    const projSel = projValues?.modelSelection?.next ?? projValues?.modelSelection?.lastUsed
    const defaultSel = serviceOf(ctx, 'agentDefaultModel')?.currentSelection?.()
    const picked = (liveSel?.provider && liveSel?.model ? { ...liveSel, source: 'session' } : undefined)
      ?? (projSel?.provider && projSel?.model ? { ...projSel, source: 'session' } : undefined)
      ?? (defaultSel?.provider && defaultSel?.model ? { ...defaultSel, source: 'default' } : undefined)
    const ref = picked ? `${picked.provider}/${picked.model}` : null
    const modelScope = ref ? await rt.sessionModelScope?.(sessionId, {}, ref) : undefined
    const reasoning = ref ? await rt.reasoningOf?.(ref, modelScope).catch(() => undefined) : undefined
    const effort = typeof picked?.reasoningEffort === 'string' && picked.reasoningEffort !== ''
      ? picked.reasoningEffort
      : null

    // Permission presets for the session (includes session-only presets such as 'auto').
    const permService = serviceOf(ctx, 'permissionPresets')
    let permission = null
    if (permService !== undefined) {
      const cat = permService.catalog?.()
      const current = (liveAgent?.session ? permService.current?.(liveAgent.session) : undefined)
        ?? projValues?.permissions?.currentValue
        ?? cat?.defaultPreset
        ?? null
      permission = {
        current,
        defaultPreset: cat?.defaultPreset ?? null,
        options: Array.isArray(cat?.options)
          ? cat.options.map(opt => ({
            value: opt.value,
            name: opt.name,
            ...(typeof opt.description === 'string' ? { description: opt.description } : {}),
          }))
          : [],
      }
    }

    // Plan mode projection state & preset availability.
    const planRaw = projValues?.plan
    const plan = {
      active: planRaw?.active === true,
      pending: planRaw?.pending === true,
      available: isPlanAvailable(liveAgent, projValues),
    }

    await rt.loadSecrets()
    const queue = queueView(sessionId, liveAgent !== undefined ? liveAgent.inbox?.nextTurn : projValues?.inbox?.['next-turn'])

    // Surface persisted `continued` questions for cold sessions too, and remember them for `live()`
    // so `ClassicQuestionDock` sees them immediately without waking the cold Agent.
    if (liveAgent === undefined) {
      const coldContinued = continuedQuestionsFromValues(sessionId, projValues)
      const prevJson = JSON.stringify(observedColdQuestions.get(sessionId) ?? [])
      const nextJson = JSON.stringify(coldContinued)
      if (coldContinued.length > 0) observedColdQuestions.set(sessionId, coldContinued)
      else observedColdQuestions.delete(sessionId)
      if (prevJson !== nextJson) notify()
    }

    const questions = userQuestionsView().filter(item => item.sessionId === sessionId)
    const todos = normalizeTodos(projValues?.todos)
    const liveGoal = liveAgent !== undefined ? (() => {
      try { return serviceOf(ctx, 'goals')?.get?.(liveAgent) ?? null } catch { return null }
    })() : null
    const goal = isOwnedClassic(sessionId) ? normalizeGoalView(liveGoal, projValues?.goal) : null
    let contextPressure = normalizeContextPressure(projValues?.contextPressure)
    const contextSession = liveAgent?.session
    const contextTarget = contextSession ?? sessionId
    // The cold projection describes the route that produced this occupancy, even when the next model differs.
    const contextSelection = contextSession === undefined
      ? projValues?.modelSelection?.lastUsed ?? projValues?.modelSelection?.next
      : undefined
    const { provider, model } = contextSelection ?? {}
    const contextOptions = typeof provider === 'string' && provider !== '' && typeof model === 'string' && model !== ''
      ? { route: { provider, model } }
      : undefined
    const measured = rt.contextRuntime?.measure?.(contextTarget, contextOptions)
    if (measured?.isLocal === true) {
      // CLI usage in the DSH log is cumulative across tool steps. Only show a fresh occupancy report.
      const used = measured.workingTokens
      if (measured.stale === true || !Number.isSafeInteger(used) || used < 0) {
        contextPressure = null
      } else {
        const resolved = await rt.contextRuntime.resolveWindow?.(contextTarget, contextOptions).catch(() => undefined)
        const size = (resolved?.source !== 'default' && Number.isSafeInteger(resolved?.window) && resolved.window > 0
          ? resolved.window
          : undefined)
          ?? (Number.isSafeInteger(measured.reportedWindow) && measured.reportedWindow > 0 ? measured.reportedWindow : undefined)
          ?? contextPressure?.contextWindow
        contextPressure = size !== undefined ? { pressureTokens: used, projectedTokens: used, contextWindow: size } : null
      }
    }
    const contextBreakdown = normalizeContextBreakdown(projValues?.contextBreakdown)

    return {
      sessionId,
      model: {
        ref,
        provider: picked?.provider ?? null,
        model: picked?.model ?? null,
        effort,
        source: picked?.source ?? null,
        ...(reasoning ? { reasoning } : {}),
      },
      permission,
      plan,
      queue,
      questions,
      ...(todos !== null ? { todos } : {}),
      ...(goal !== null ? { goal } : {}),
      ...(contextPressure !== null ? { contextPressure } : {}),
      ...(contextBreakdown !== null ? { contextBreakdown } : {}),
    }
  }

  async function selectClassicModel(body, signal) {
    writeCheck()
    await rt.load()
    const sessionId = requireSessionId(body?.sessionId)
    if (!isOwnedClassic(sessionId)) throw refused('Session model selection applies to Classic sessions only')
    const controller = serviceOf(ctx, 'sessionController')
    if (typeof controller?.selectModel !== 'function') throw refused('Model selection is unavailable on this host')

    const currentControls = await readControls(sessionId, signal)
    const rawRef = body?.ref === undefined || body?.ref === null ? currentControls.model?.ref : String(body.ref).trim()
    if (!rawRef) throw invalid('Choose a model first')
    const modelScope = await rt.sessionModelScope?.(sessionId, {}, rawRef)
    const ref = await rt.resolveModel(rawRef, modelScope)
    const { provider, model } = splitRef(ref)
    if (!provider || !model) throw invalid('Invalid model reference')

    let reasoningEffort
    if (body?.effort !== undefined) {
      if (body.effort === null || body.effort === '') {
        reasoningEffort = undefined
      } else {
        reasoningEffort = await rt.resolveEffort(ref, String(body.effort), modelScope)
      }
    } else if (ref === currentControls.model?.ref && currentControls.model?.effort) {
      reasoningEffort = await rt.resolveEffort(ref, currentControls.model.effort, modelScope).catch(() => undefined)
    }

    try {
      const select = () => controller.selectModel({
        sessionId,
        provider,
        model,
        ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      })
      await (rt.withSessionModelScope === undefined ? select() : rt.withSessionModelScope(provider, model, modelScope, select))
    } catch (error) {
      throw windowError(error)
    }
    notify()
    return await readControls(sessionId, signal)
  }

  async function setClassicPermission(body, signal) {
    writeCheck()
    await rt.load()
    const sessionId = requireSessionId(body?.sessionId)
    if (!isOwnedClassic(sessionId)) throw refused('Session permission preset applies to Classic sessions only')
    const preset = typeof body?.preset === 'string' ? body.preset.trim() : ''
    if (preset === '') throw invalid('Choose a permission preset')
    const permService = serviceOf(ctx, 'permissionPresets')
    if (permService === undefined) throw refused('Permissions are not available on this host')
    // Validate preset name against DSH's registry before touching the session.
    let spec
    try {
      spec = permService.resolve(preset)
    } catch (error) {
      throw invalid(error?.message || `Unknown permission preset "${preset}"`)
    }
    const agent = await rt.resolveAgent(sessionId)
    const commands = serviceOf(ctx, 'commands')
    const hasPermissionCmd = typeof commands?.list === 'function'
      && commands.list(agent).some(cmd => cmd?.name === 'permission')
    if (hasPermissionCmd && typeof commands?.execute === 'function') {
      const exec = await commands.execute(agent, `/permission ${preset}`, [], signal ?? AbortSignal.timeout(15_000))
      if (exec?.result?.kind === 'error') throw refused(exec.result.text || 'Could not change permission preset')
    } else {
      permService.set(agent.session, preset)
    }
    // A local agent CLI took its permission mode when it opened: a tighter preset
    // restarts it now; full access waits for the next turn to reopen it.
    if (!(spec?.sandbox === 'danger-full-access' && spec?.approval === 'never')) await rt.closeLocalAgentSession?.(sessionId, 'the permission mode changed')
    notify()
    return await readControls(sessionId, signal)
  }

  async function listCommands(body) {
    await rt.load()
    const sessionId = requireSessionId(body?.sessionId)
    if (!isOwnedClassic(sessionId)) return { commands: [] }
    const commands = serviceOf(ctx, 'commands')
    if (typeof commands?.list !== 'function') return { commands: [] }
    const liveAgent = serviceOf(ctx, 'agents')?.get?.(sessionId)
    // Never wake a cold Agent from browsing sessions; only resolve when explicitly asked (`wake: true`)
    // and the host is writable. Otherwise return global commands (`commands.list(undefined)`).
    let agent = liveAgent
    if (agent === undefined && body?.wake === true && rt.readOnly?.() === undefined) {
      agent = await rt.resolveAgent(sessionId)
    }
    const list = commands.list(agent) ?? []
    return {
      commands: list.map((item) => {
        const aliases = aliasesOfDescriptor(item)
        return {
          name: item.name,
          description: item.description ?? '',
          ...(aliases.length > 0 ? { aliases } : {}),
          ...(item.input !== undefined ? { input: item.input } : {}),
          ...(item.definitionId !== undefined ? { definitionId: item.definitionId } : {}),
        }
      }),
    }
  }

  async function runCommand(body, signal) {
    writeCheck()
    await rt.load()
    const sessionId = requireSessionId(body?.sessionId)
    if (!isOwnedClassic(sessionId)) throw refused('Host commands run in Classic sessions only')
    const line = typeof body?.line === 'string' ? body.line.trim() : ''
    if (!line.startsWith('/') || line.length < 2) throw invalid('A slash command is required')
    const commands = serviceOf(ctx, 'commands')
    if (typeof commands?.execute !== 'function') throw refused('Commands are not available on this host')
    const claimed = typeof body?.claimAttachments === 'function'
      ? await body.claimAttachments(sessionId, signal)
      : { submittedAttachments: Array.isArray(body?.submittedAttachments) ? body.submittedAttachments : [], restore: () => {} }
    let execution
    try {
      const agent = await rt.resolveAgent(sessionId)
      const descriptors = typeof commands?.list === 'function' ? commands.list(agent) : []
      const canonicalLine = canonicalizeCommandLine(line, descriptors)
      execution = await commands.execute(agent, canonicalLine, claimed.submittedAttachments, signal ?? AbortSignal.timeout(30_000))
    } catch (error) {
      claimed.restore?.()
      throw error
    }
    notify()
    if (execution === undefined) {
      return { matched: false, result: null }
    }
    return {
      matched: true,
      result: execution.result ?? null,
      controls: await readControls(sessionId, signal).catch(() => undefined),
    }
  }

  async function recordSessionFeedback(body, signal) {
    writeCheck()
    await rt.load()
    const sessionId = requireSessionId(body?.sessionId)
    if (!isOwnedClassic(sessionId)) throw refused('Session feedback applies to Classic sessions only')
    const text = typeof body?.text === 'string' ? body.text.trim() : ''
    const category = typeof body?.category === 'string' && body.category.trim() !== '' ? body.category.trim() : undefined
    if (text === '' && category === undefined) throw invalid('Feedback text or category is required')
    const agent = await rt.resolveAgent(sessionId)
    const feedbackService = serviceOf(ctx, 'sessionFeedback')
    if (typeof feedbackService?.record === 'function') {
      const res = await feedbackService.record({
        sessionId: agent?.session?.id ?? sessionId,
        ...(text !== '' ? { text } : {}),
        ...(category !== undefined ? { category } : {}),
      })
      if (res?.ok === false) throw refused(res?.error?.message || 'Could not record feedback')
      notify()
      return { recorded: true }
    }
    const commands = serviceOf(ctx, 'commands')
    if (typeof commands?.execute === 'function') {
      const payload = [category ? `[${category}]` : '', text].filter(Boolean).join(' ')
      const exec = await commands.execute(agent, `/feedback ${payload}`, [], signal ?? AbortSignal.timeout(15_000))
      if (exec?.result?.kind === 'error') throw refused(exec.result.text || 'Could not record feedback')
      notify()
      return { recorded: true, result: exec?.result ?? null }
    }
    throw refused('Session feedback is unavailable on this host')
  }

  async function listSkills(body, signal) {
    await rt.load()
    const sessionId = requireSessionId(body?.sessionId)
    if (!isOwnedSession(sessionId)) return { skills: [] }
    const catalog = serviceOf(ctx, 'sessionSkillCatalog')
    if (typeof catalog?.list !== 'function') return { skills: [] }
    try {
      const value = await catalog.list({ sessionId }, signal ?? AbortSignal.timeout(15_000))
      return { skills: Array.isArray(value?.skills) ? value.skills : [] }
    } catch {
      return { skills: [] }
    }
  }

  async function listFiles(body, signal) {
    await rt.load()
    const sessionId = requireSessionId(body?.sessionId)
    if (!isOwnedSession(sessionId)) return { files: [] }
    const query = typeof body?.query === 'string' ? body.query.slice(0, 500) : ''
    const effectiveSignal = signal ?? AbortSignal.timeout(10_000)

    // For live Classic Agent sessions, keep DSH's fileReferences service while filtering
    // protected DS Bot/DSH data roots and symlink escapes; never wake cold sessions on `@`.
    const classic = isOwnedClassic(sessionId)
    const liveAgent = classic ? serviceOf(ctx, 'agents')?.get?.(sessionId) : undefined
    const refs = liveAgent !== undefined ? serviceOf(ctx, 'fileReferences') : undefined
    let realRoot = null
    let extraRoots = []
    try {
      if (classic) {
        realRoot = await resolveClassicSessionRoot(rt, ctx, sessionId, liveAgent, effectiveSignal)
      } else {
        const roots = await resolveSafeSessionRoots(rt, ctx, sessionId)
        realRoot = roots[0]?.path ?? null
        extraRoots = roots.slice(1)
      }
    } catch {
      realRoot = null
      extraRoots = []
    }

    if (liveAgent !== undefined && typeof refs?.list === 'function') {
      try {
        const list = await refs.list(liveAgent, query, effectiveSignal)
        if (!Array.isArray(list)) return { files: [] }
        const out = []
        for (const entry of list) {
          const rawPath = String(entry?.path ?? '')
          if (rawPath === '' || rawPath.includes('\0')) continue
          if (realRoot !== null) {
            const candidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(realRoot, rawPath)
            let realEntry
            try { realEntry = await realpath(candidate) } catch { continue }
            if (!withinRootDir(realEntry, realRoot)) continue
            if (await defaultProtectedCheck(rt, realEntry)) continue
          }
          out.push({ path: rawPath.split(sep).join('/'), kind: entry.kind === 'directory' ? 'directory' : 'file' })
        }
        return { files: out }
      } catch {
        return { files: [] }
      }
    }

    if (realRoot === null) return { files: [] }
    try {
      const stripInternal = entry => ({ path: entry.path, kind: entry.kind })
      if (extraRoots.length === 0) {
        const files = await listSafeWorkspaceFiles(rt, realRoot, query, effectiveSignal)
        return { files: files.map(stripInternal) }
      }
      const rootCount = 1 + extraRoots.length
      const perRootWalked = Math.max(500, Math.floor(LIST_FILES_MAX_WALKED / rootCount))
      const buckets = await Promise.all([
        listSafeWorkspaceFiles(rt, realRoot, query, effectiveSignal, {
          maxResults: LIST_FILES_MAX_RESULTS,
          maxWalked: perRootWalked,
        }),
        ...extraRoots.map(extra => listSafeWorkspaceFiles(rt, extra.path, query, effectiveSignal, {
          maxResults: LIST_FILES_MAX_RESULTS,
          maxWalked: perRootWalked,
          absolutePrefix: extra.path,
          matchPrefix: extra.name,
        })),
      ])
      // Interleave results round-robin across all roots so a large primary folder can never
      // starve extra project folders, and deduplicate overlapping/nested roots by real path.
      const files = []
      const seenReal = new Set()
      const cursors = buckets.map(() => 0)
      while (files.length < LIST_FILES_MAX_RESULTS) {
        let progressed = false
        for (let i = 0; i < buckets.length && files.length < LIST_FILES_MAX_RESULTS; i += 1) {
          const bucket = buckets[i]
          while (cursors[i] < bucket.length) {
            const candidate = bucket[cursors[i]++]
            const key = process.platform === 'win32' ? candidate.realPath.toLowerCase() : candidate.realPath
            if (seenReal.has(key)) continue
            seenReal.add(key)
            files.push(stripInternal(candidate))
            progressed = true
            break
          }
        }
        if (!progressed) break
      }
      return { files }
    } catch {
      return { files: [] }
    }
  }

  async function answerUserQuestion(body) {
    writeCheck()
    await rt.load()
    const sessionId = requireSessionId(body?.sessionId)
    if (!isDrawableQuestionSession(sessionId)) throw notFound('Unknown session')
    const requestId = typeof body?.requestId === 'string' ? body.requestId.trim() : ''
    if (requestId === '') throw invalid('A question id is required')

    const entry = pendingQuestions.get(requestId)
    if (entry !== undefined) {
      if (entry.sessionId !== sessionId) throw stale('This question is no longer open')
      const answers = normalizeAnswers(body?.answers, entry.questions)
      pendingQuestions.delete(requestId)
      entry.resolve({ answers })
      return { accepted: true }
    }

    if (requestId.startsWith('continued:')) {
      const callId = requestId.slice('continued:'.length)
      const userQuestions = serviceOf(ctx, 'userQuestions')
      if (typeof userQuestions?.answer !== 'function') throw stale('This question is no longer open')
      const agent = await rt.resolveAgent(sessionId)
      observedColdQuestions.delete(sessionId)
      const match = continuedQuestionsFor(agent).find(item => item.callId === callId)
      if (match === undefined) throw stale('This question is no longer open')
      const answers = normalizeAnswers(body?.answers, match.questions)
      const accepted = userQuestions.answer(agent, callId, { answers })
      notify()
      if (!accepted) throw stale('This question is no longer open')
      return { accepted: true }
    }

    throw stale('This question is no longer open')
  }

  async function dismissUserQuestion(body) {
    writeCheck()
    await rt.load()
    const sessionId = requireSessionId(body?.sessionId)
    if (!isDrawableQuestionSession(sessionId)) throw notFound('Unknown session')
    const requestId = typeof body?.requestId === 'string' ? body.requestId.trim() : ''
    if (requestId === '') throw invalid('A question id is required')
    const entry = pendingQuestions.get(requestId)
    if (entry === undefined || entry.sessionId !== sessionId) throw stale('This question is no longer open')
    pendingQuestions.delete(requestId)
    entry.reject(userQuestionError('Cancelled by user', 'ASK_CANCELLED'))
    return { accepted: true }
  }

  async function holdUserQuestion(body) {
    writeCheck()
    await rt.load()
    const sessionId = requireSessionId(body?.sessionId)
    if (!isDrawableQuestionSession(sessionId)) throw notFound('Unknown session')
    const requestId = typeof body?.requestId === 'string' ? body.requestId.trim() : ''
    if (requestId === '') throw invalid('A question id is required')
    const entry = pendingQuestions.get(requestId)
    if (entry === undefined || entry.sessionId !== sessionId) throw stale('This question is no longer open')
    const held = body?.held !== false
    return { accepted: entry.setHeld?.(held) === true, held: entry.held === true }
  }

  async function updateQueue(body) {
    writeCheck()
    await rt.load()
    const sessionId = requireSessionId(body?.sessionId)
    if (!isOwnedSession(sessionId)) throw notFound('Unknown session')
    const action = body?.action
    if (!action || typeof action !== 'object') throw invalid('A queue action is required')
    const controller = serviceOf(ctx, 'sessionController')
    if (typeof controller?.updateQueue !== 'function') throw refused('Queue actions are unavailable on this host')

    const removeForMove = (agent, message) => (typeof rt.removeInboxMessageForMove === 'function'
      ? rt.removeInboxMessageForMove(agent, message)
      : agent.inbox.remove(message.id))

    const appendToLane = (agent, lane, items) => {
      if (items.length === 0) return
      if (typeof agent.inbox?.splice === 'function') {
        const list = lane === 'next-step' ? (agent.inbox.nextStep ?? []) : (agent.inbox.nextTurn ?? [])
        agent.inbox.splice(lane, list.length, 0, items)
      } else {
        for (const message of items) agent.inbox.append(lane, message)
      }
    }

    const steerAll = async (ids) => {
      if (isForegroundBotSession(sessionId) && typeof rt.steerQueued === 'function') {
        const outcome = rt.steerQueued(sessionId, ids)
        if (outcome?.fallback !== true) {
          notify()
          return { accepted: (outcome?.steered ?? 0) > 0, steered: outcome?.steered ?? 0 }
        }
      }
      const liveAgent = serviceOf(ctx, 'agents')?.get?.(sessionId)
      const userRows = serializeQueueRows(liveAgent?.inbox?.nextTurn).filter(row => row.source?.kind === 'user')
      const wanted = ids ? userRows.filter(row => ids.includes(row.id)) : userRows
      let steered = 0
      for (const row of wanted) {
        try {
          await controller.updateQueue({ sessionId, itemId: row.id, action: { kind: 'steer' } })
          steered += 1
        } catch (error) {
          if (error?.code === 'session/queue-item-not-found' || error?.code === 'session/steer-unavailable') break
          throw windowError(error)
        }
      }
      notify()
      return { accepted: steered > 0, steered }
    }

    const steerOne = async (itemId) => {
      if (isForegroundBotSession(sessionId) && typeof rt.steerQueued === 'function') {
        const outcome = rt.steerQueued(sessionId, [itemId], { kinds: OWN_QUEUE_KINDS })
        if (outcome?.fallback !== true) {
          notify()
          const steered = outcome?.steered ?? 0
          if (steered > 0) return { accepted: true, steered }
          const stillQueued = (serviceOf(ctx, 'agents')?.get?.(sessionId)?.inbox?.nextTurn ?? []).some(row => row?.id === itemId)
          return {
            accepted: false,
            steered: 0,
            code: stillQueued ? 'session/steer-unavailable' : 'session/queue-item-not-found',
          }
        }
      }
      try {
        await controller.updateQueue({ sessionId, itemId, action: { kind: 'steer' } })
        notify()
        return { accepted: true }
      } catch (error) {
        if (error?.code === 'session/queue-item-not-found' || error?.code === 'session/steer-unavailable') {
          notify()
          return { accepted: false, code: error.code }
        }
        throw windowError(error)
      }
    }

    // Wake an idle (or cold/maintenance) session to run queued `next-turn` item(s) immediately,
    // preserving FIFO order and leaving unselected rows untouched in `next-turn`.
    // Restricted to foreground Bot DMs and owned Classic sessions so group rooms, room members,
    // background tasks, and retired past parts never bypass room stop-guards or ledger drains.
    const sendQueuedIdle = async (ids, kinds) => {
      if (Array.isArray(ids) && ids.length === 0) return { accepted: false, sent: 0 }
      if (!isOwnedClassic(sessionId) && !isForegroundBotSession(sessionId)) {
        return { accepted: false, sent: 0, code: 'session/steer-unavailable' }
      }
      let agent = serviceOf(ctx, 'agents')?.get?.(sessionId)
      if (agent === undefined && typeof rt.resolveAgent === 'function') {
        try {
          agent = await rt.resolveAgent(sessionId)
        } catch (error) {
          if (error?.code === 'session/not-found' || error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
            notify()
            return { accepted: false, sent: 0, code: 'session/queue-item-not-found' }
          }
          throw windowError(error)
        }
      }
      if (agent === undefined) {
        notify()
        return { accepted: false, sent: 0, code: 'session/queue-item-not-found' }
      }
      const projections = serviceOf(ctx, 'sessionProjections')
      if (agent.session && typeof projections?.snapshot === 'function') {
        try {
          const subagentIdentity = projections.snapshot(agent.session, ['subagent']).values?.subagent
          if (subagentIdentity && (subagentIdentity.mode !== 'continuable'
            || (typeof agent.session.isOwnSeq === 'function' && !agent.session.isOwnSeq(subagentIdentity.seq)))) {
            throw refused('This subagent session is read-only')
          }
        } catch (error) {
          if (error?.code === 'bot/refused') throw error
        }
      }
      if (agent.status === 'running') return null
      if (rt.isSwitchingPart?.(sessionId) === true || rt.isHandingOff?.(sessionId) === true) {
        notify()
        return { accepted: false, sent: 0, code: 'session/steer-unavailable' }
      }
      rt.cancelIdleCompaction?.(sessionId)
      const wanted = Array.isArray(ids) ? new Set(ids) : undefined
      const initialNextTurn = agent.inbox?.nextTurn ?? []
      if (!initialNextTurn.some(message => message && kinds.has(message.source?.kind) && (wanted === undefined || wanted.has(message.id)))) {
        notify()
        return { accepted: false, sent: 0, code: 'session/queue-item-not-found' }
      }
      if (typeof rt.ensureCapabilities === 'function') {
        await rt.ensureCapabilities(sessionId, { visible: true }).catch(() => {})
      }
      if (agent.status === 'running') return null
      if (rt.isSwitchingPart?.(sessionId) === true || rt.isHandingOff?.(sessionId) === true) {
        notify()
        return { accepted: false, sent: 0, code: 'session/steer-unavailable' }
      }
      const liveNextTurn = [...(agent.inbox?.nextTurn ?? [])]
      const removedAll = []
      const removedSelected = []
      const removedRest = []
      const claimedIds = new Set()
      let offClaimed
      try {
        for (const message of liveNextTurn) {
          if (!message?.id) continue
          const isTarget = kinds.has(message.source?.kind) && (wanted === undefined || wanted.has(message.id))
          if (removeForMove(agent, message)) {
            removedAll.push(message)
            if (isTarget) removedSelected.push(message)
            else removedRest.push(message)
          }
        }
        if (removedSelected.length === 0) {
          appendToLane(agent, 'next-turn', removedRest)
          removedRest.length = 0
          notify()
          return { accepted: false, sent: 0, code: 'session/queue-item-not-found' }
        }
        const tail = removedSelected.pop()
        appendToLane(agent, 'next-step', removedSelected)
        if (typeof ctx.on === 'function') {
          offClaimed = ctx.on('agent/inbox/claimed', ({ agent: claimedAgent, message } = {}) => {
            if ((claimedAgent?.id ?? claimedAgent?.session?.id) === sessionId && typeof message?.id === 'string') {
              claimedIds.add(message.id)
            }
          })
        }
        if (typeof agent.send === 'function') agent.send(tail, 'next-turn', true)
        else if (typeof agent.followup === 'function') agent.followup(tail)
        else agent.inbox.prepend('next-turn', tail)
      } catch (error) {
        try {
          for (const message of removedSelected) {
            if (!claimedIds.has(message.id) && (agent.inbox?.nextStep ?? []).some(item => item?.id === message.id)) {
              removeForMove(agent, message)
            }
          }
          const alreadyInNextTurn = new Set((agent.inbox?.nextTurn ?? []).map(item => item?.id))
          const toRestore = removedAll.filter(message => !claimedIds.has(message.id) && !alreadyInNextTurn.has(message.id))
          appendToLane(agent, 'next-turn', toRestore)
          removedRest.length = 0
        } catch { /* best-effort rollback */ }
        throw windowError(error)
      } finally {
        offClaimed?.()
        if (removedRest.length > 0) {
          try { appendToLane(agent, 'next-turn', removedRest) } catch { /* ignore */ }
        }
      }
      notify()
      return { accepted: true, sent: removedSelected.length + 1 }
    }

    if (action.kind === 'steer-all') {
      const ids = Array.isArray(body?.itemIds) ? body.itemIds.filter(id => typeof id === 'string' && id !== '') : undefined
      return await steerAll(ids)
    }

    if (action.kind === 'send-all') {
      const ids = Array.isArray(body?.itemIds) ? body.itemIds.filter(id => typeof id === 'string' && id !== '') : undefined
      const sentResult = await sendQueuedIdle(ids, new Set(['user']))
      if (sentResult !== null) return sentResult
      return await steerAll(ids)
    }

    const itemId = typeof body?.itemId === 'string' ? body.itemId.trim() : ''
    if (itemId === '') throw invalid('A queued item id is required')

    if (action.kind === 'steer') {
      return await steerOne(itemId)
    }

    if (action.kind === 'send') {
      const sentResult = await sendQueuedIdle([itemId], OWN_QUEUE_KINDS)
      if (sentResult !== null) return sentResult
      return await steerOne(itemId)
    }

    if (action.kind === 'remove') {
      try {
        await controller.updateQueue({ sessionId, itemId, action: { kind: 'remove' } })
        notify()
        return { accepted: true }
      } catch (error) {
        if (error?.code === 'session/queue-item-not-found') {
          notify()
          return { accepted: false, code: error.code }
        }
        throw windowError(error)
      }
    }

    if (action.kind === 'edit') {
      const text = typeof action.text === 'string' ? action.text : ''
      if (text.trim() === '') throw invalid('Message text is required')
      // Defense in depth: reject editing queued rows that contain non-text blocks so attachments are never dropped.
      const liveAgent = serviceOf(ctx, 'agents')?.get?.(sessionId)
      const existingRow = liveAgent?.inbox?.nextTurn?.find?.(row => row?.id === itemId)
        ?? (() => {
          const retained = serviceOf(ctx, 'sessions')?.list?.()?.find?.(item => item?.id === sessionId)
          const projections = serviceOf(ctx, 'sessionProjections')
          if (!retained || typeof projections?.snapshot !== 'function') return undefined
          try {
            return projections.snapshot(retained, ['inbox']).values?.inbox?.['next-turn']?.find?.(row => row?.id === itemId)
          } catch {
            return undefined
          }
        })()
      if (Array.isArray(existingRow?.content) && existingRow.content.some(block => block?.type !== 'text')) {
        throw invalid('Queued messages with non-text content cannot be edited')
      }
      try {
        await controller.updateQueue({ sessionId, itemId, action: { kind: 'edit', content: [{ type: 'text', text }] } })
        notify()
        return { accepted: true }
      } catch (error) {
        if (error?.code === 'session/queue-item-not-found') {
          notify()
          return { accepted: false, code: error.code }
        }
        throw windowError(error)
      }
    }

    throw invalid('Unknown queue action')
  }

  const SESSION_CONTROL_NAMES = new Set([
    'controls',
    'model',
    'permission',
    'commands',
    'command-run',
    'skills',
    'files',
    'question-answer',
    'question-dismiss',
    'question-hold',
    'queue-update',
    'feedback',
  ])

  const sessionControlsEndpoint = async (name, body = {}, signal) => {
    switch (name) {
      case 'controls':
        return await readControls(requireSessionId(body?.sessionId), signal)
      case 'model':
        return await selectClassicModel(body, signal)
      case 'permission':
        return await setClassicPermission(body, signal)
      case 'commands':
        return await listCommands(body)
      case 'command-run':
        return await runCommand(body, signal)
      case 'skills':
        return await listSkills(body, signal)
      case 'files':
        return await listFiles(body, signal)
      case 'question-answer':
        return await answerUserQuestion(body)
      case 'question-dismiss':
        return await dismissUserQuestion(body)
      case 'question-hold':
        return await holdUserQuestion(body)
      case 'queue-update':
        return await updateQueue(body)
      case 'feedback':
        return await recordSessionFeedback(body, signal)
      default:
        throw notFound(`Unknown endpoint session-${name}`)
    }
  }

  ctx.effect?.(() => () => {
    offProjections?.()
    observedColdQuestions.clear()
    for (const entry of Array.from(pendingQuestions.values())) {
      entry.reject(userQuestionError('DS Bot is shutting down', 'ASK_ABORTED'))
    }
    pendingQuestions.clear()
  }, 'ds-bot: session controls')

  Object.assign(rt, {
    hasSessionControlEndpoint: name => SESSION_CONTROL_NAMES.has(name),
    sessionControlsEndpoint,
    userQuestionsView,
    sessionQueuesView,
    onLocalFeedLost,
    onLocalFeedConnected,
  })
}
