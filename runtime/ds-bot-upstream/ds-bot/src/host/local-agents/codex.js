// The Codex app-server engine: `codex app-server --listen stdio://`.
// Each live Session has its own process and resumable thread. Turns stream
// item notifications back.
import { JsonRpcPeer, wireProcess, EventQueue } from './jsonrpc.js'
import { PROBE_FORCE_KILL_AFTER_MS, cleanEnv, findEngineExecutableForLaunch, probeEnv, spawnAgent, terminateChild } from './discover.js'
import { bareToolName, isMetaToolCall, sortEfforts } from './engines.js'
import { stdioBridgePath } from './mcp-bridge.js'

// The name the loopback MCP server is registered under in each thread's config.
const MCP_SERVER = 'dsbot'
const CANCEL_ACK_TIMEOUT_MS = 3_000
const DEFAULT_FORCE_KILL_AFTER_MS = 5_000
const POST_KILL_CLOSE_MS = 250

function teamMcpConfig(mcp) {
  if (mcp === undefined) return {}
  // Codex loads ~/.codex/.env after spawning, overriding inherited proxy settings.
  // Only the bridge to DS Bot bypasses those settings; Codex's other traffic is untouched.
  const loopback = new URL(mcp.url).hostname
  return { config: { mcp_servers: { [MCP_SERVER]: {
    command: process.execPath,
    args: [stdioBridgePath(), '--no-notification-stream'],
    env: {
      ELECTRON_RUN_AS_NODE: '1',
      DSBOT_MCP_URL: mcp.url,
      DSBOT_MCP_TOKEN: mcp.token,
      NO_PROXY: loopback,
      no_proxy: loopback,
    },
  } } } }
}

export class CodexEngine {
  constructor(route, engine, { findExecutable, onQuotaUpdate, cancelAckTimeoutMs = CANCEL_ACK_TIMEOUT_MS } = {}) {
    this.route = route
    this.engine = engine
    this.findExecutable = findExecutable
    this.onQuotaUpdate = onQuotaUpdate
    this.cancelAckTimeoutMs = cancelAckTimeoutMs
    this.child = undefined
    this.peer = undefined
    this.starting = undefined
    this.forkSupported = undefined
    this.threads = new Map()
    this.probeEngines = new Set()
  }

  // Reuses the already-running app-server peer for instant zero-spawn quota reads.
  readRateLimits({ signal, timeout = 8_000 } = {}) {
    if (this.peer === undefined || this.child === undefined) return Promise.resolve(undefined)
    if (signal?.aborted) return Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
    const req = this.peer.request('account/rateLimits/read', {}, { timeout })
    if (signal === undefined) return req
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      signal.addEventListener('abort', onAbort, { once: true })
      req.then(
        (value) => { signal.removeEventListener('abort', onAbort); resolve(value) },
        (error) => { signal.removeEventListener('abort', onAbort); reject(error) },
      )
    })
  }

  threadFor(dshSessionId) {
    let thread = this.threads.get(dshSessionId)
    // A thread whose process exited keeps its queue and, with it, the pump
    // still waiting there: a resumed thread needs a fresh one.
    if (thread === undefined || thread.dead) {
      const queue = new EventQueue()
      thread = {
        dshSessionId,
        threadId: undefined,
        dead: false,
        lastTotal: undefined,
        awaitingFirstPrompt: false,
        activeTools: new Map(),
        anonymousTools: 0,
        cancelledTurns: new Set(),
        pendingInterrupt: undefined,
        interruptFailed: false,
        pendingStart: undefined,
        push: event => queue.push(event),
        next: () => queue.next(),
        drainQueue: () => queue.drain(),
      }
      this.threads.set(dshSessionId, thread)
    }
    return thread
  }

  resolveThread(sessionOrId) {
    if (sessionOrId === undefined || sessionOrId === null) return undefined
    if (typeof sessionOrId === 'object') return sessionOrId
    if (typeof sessionOrId === 'string') {
      const byDsh = this.threads.get(sessionOrId)
      if (byDsh !== undefined) return byDsh
      for (const entry of this.threads.values()) {
        if (entry.threadId === sessionOrId) return entry
      }
    }
    return undefined
  }

  hasActiveTools(thread) {
    return (thread?.activeTools?.size ?? 0) > 0 || (thread?.anonymousTools ?? 0) > 0
  }

  clearActiveTools(thread, turnId) {
    if (thread === undefined) return false
    const had = this.hasActiveTools(thread)
    if (!had) return false
    if (turnId === undefined || thread.turnId === undefined || thread.turnId === turnId) {
      thread.activeTools.clear()
      thread.anonymousTools = 0
    } else {
      for (const [id, itemTurnId] of thread.activeTools) {
        if (itemTurnId === turnId) thread.activeTools.delete(id)
      }
    }
    return !this.hasActiveTools(thread)
  }

  noteToolStarted(thread, item, turnId) {
    if (turnId !== undefined && turnId === thread.completedTurnId) return
    const id = toolItemId(item)
    if (id !== undefined) thread.activeTools.set(id, turnId)
    else thread.anonymousTools += 1
  }

  noteToolCompleted(thread, item) {
    if (!this.hasActiveTools(thread)) return false
    const id = toolItemId(item)
    let removed = false
    if (id !== undefined) {
      removed = thread.activeTools.delete(id)
    } else if (item?.type !== undefined && thread.anonymousTools > 0) {
      thread.anonymousTools -= 1
      removed = true
    }
    return removed && !this.hasActiveTools(thread)
  }

  // Same contract as AcpEngine/ClaudeEngine: true while a tool item started on
  // this thread has not completed, so the adapter extends its silence timeout.
  toolRunning(sessionOrId) {
    const thread = this.resolveThread(sessionOrId)
    return thread !== undefined
      && !thread.dead
      && this.threads.get(thread.dshSessionId) === thread
      && this.hasActiveTools(thread)
  }

  async ensure({ probe = false } = {}) {
    // A peer exists before its handshake has finished; other callers wait for it.
    if (this.starting !== undefined) return this.starting
    if (this.peer !== undefined) return this.peer
    const bin = findEngineExecutableForLaunch(this.engine, this.findExecutable)
    const starting = bin instanceof Promise ? bin.then(path => {
      if (this.starting !== starting) throw Object.assign(new Error(`${this.engine.name} closed while starting`), { code: 'LOCAL_AGENT_EXIT' })
      return this.startPeer({ probe, bin: path })
    }) : this.startPeer({ probe, bin })
    this.starting = starting
    try {
      return await starting
    } finally {
      if (this.starting === starting) this.starting = undefined
    }
  }

  async startPeer({ probe, bin }) {
    if (bin === undefined) throw Object.assign(new Error(`${this.engine.name} is not installed`), { code: 'NO_ADAPTER' })
    this.bin = bin
    const child = spawnAgent(bin, this.engine.args ?? [], {
      env: (probe ? probeEnv : cleanEnv)(this.engine.env ?? {}),
      stdio: ['pipe', 'pipe', 'inherit'],
      windowsHide: true,
    })
    this.child = child
    const peer = this.peer = new JsonRpcPeer((line, onWritten) => {
      if (child.stdin.destroyed || child.stdin.writableEnded || !child.stdin.writable) {
        if (onWritten !== undefined) throw new Error(`${this.engine.name} stdin is closed`)
        return
      }
      child.stdin.write(`${JSON.stringify(line)}\n`, (err) => {
        onWritten?.(err ?? undefined)
      })
    })
    wireProcess(child, peer)
    child.stdout?.on?.('error', () => {})
    child.stderr?.on?.('error', () => {})
    let settledExit = false
    const gone = (error) => {
      if (settledExit) return
      settledExit = true
      peer.close(error)
      destroyChildStreams(child)
      // A process close() let go of must not take the one that replaced it along.
      if (this.child !== child) return
      this.child = undefined
      this.peer = undefined
      for (const thread of this.threads.values()) {
        this.releaseCompaction(thread)
        this.clearActiveTools(thread)
        thread.pendingInterrupt?.settle?.('failed')
        thread.pendingInterrupt = undefined
        thread.interruptFailed = false
        if (thread.pendingStart !== undefined) {
          thread.pendingStart.aborted = true
          thread.pendingStart.release?.()
        }
        thread.pendingStart = undefined
        thread.cancelledTurns?.clear()
        thread.dead = true
        thread.push({ type: 'error', error })
      }
    }
    child.on('exit', () => gone(new Error(`${this.engine.name} exited`)))
    // A CLI that cannot start at all (a broken install, a missing interpreter)
    // raises 'error', never 'exit'; unheard it takes the host down.
    child.on('error', error => gone(Object.assign(new Error(`${this.engine.name} could not start: ${error.message}`), { code: 'LOCAL_AGENT_EXIT' })))
    peer.notificationHandler = (method, params) => {
      if (this.peer !== peer) return
      this.onNotice(method, params)
    }
    peer.requestHandler = (method, params) => {
      if (this.peer !== peer) return Promise.reject({ code: -32603, message: 'stale peer' })
      return this.onRequest(method, params)
    }
    try {
      await peer.request('initialize', { clientInfo: { name: 'ds-bot', title: null, version: '1' } }, { timeout: 30_000 })
      if (this.child !== child) {
        throw Object.assign(new Error(`${this.engine.name} closed while starting`), { code: 'LOCAL_AGENT_EXIT' })
      }
      peer.notify('initialized', {})
      return peer
    } catch (error) {
      peer.close(error)
      if (this.child === child) {
        this.child = undefined
        this.peer = undefined
        this.trackClosing(closeChild(child, { forceKillAfterMs: probe ? PROBE_FORCE_KILL_AFTER_MS : undefined }))
      }
      throw error
    }
  }

  onNotice(method, params) {
    const thread = [...this.threads.values()].find(entry => entry.threadId === params?.threadId)
    switch (method) {
      case 'turn/started':
        if (thread !== undefined) this.activateTurn(thread, params?.turn?.id)
        break
      case 'item/started':
      case 'item/completed': {
        const item = params?.item ?? {}
        if (thread === undefined) break
        // Every event names its turn, so the adapter can tell a finished turn's
        // leftovers from the turn it reads now (#1513).
        const turnId = params?.turnId
        if (turnId !== undefined && thread.cancelledTurns?.has(turnId)) break
        // Codex 0.166 condenses as an item of its own, in a turn of its own or mid-turn.
        if (item.type === 'contextCompaction' || item.type === 'context_compaction') {
          if (method === 'item/started') this.activateTurn(thread, turnId)
          thread.push({ type: 'compaction', status: method === 'item/started' ? 'started' : 'completed', ...(turnId === undefined ? {} : { turnId }) })
          break
        }
        if (item.type === 'agentMessage' || item.type === 'agent_message') {
          if ((item.text ?? '') !== '') thread.push({ type: 'text', text: item.text, turnId })
        } else if (item.type === 'reasoning') {
          const thought = (item.content ?? []).join('') || item.text || ''
          if (thought !== '') thread.push({ type: 'thought', text: thought, turnId })
        } else if (method === 'item/started' && item.type !== undefined && !NON_ACTIVITY_ITEMS.has(item.type)) {
          this.noteToolStarted(thread, item, turnId)
          const team = item.type === 'mcpToolCall' && (item.server === MCP_SERVER || item.serverName === MCP_SERVER)
          // The CLI's own discovery plumbing (search_tool/use_tool and friends) is
          // noise in the user's chat: a transient status, not an activity line.
          const meta = !team && isMetaToolCall({ name: item.type === 'mcpToolCall' ? item.tool : bareToolName(item.type) })
          thread.push({ type: meta ? 'status' : 'activity', text: meta ? 'Working…' : `▸ ${activityOf(item)}`, turnId, ...(team ? { team: true } : {}) })
        } else if (method === 'item/completed' && !NON_ACTIVITY_ITEMS.has(item.type)) {
          // Once the last open tool completes, restore the normal idle window and
          // clear any stale tool indicator (same contract as AcpEngine/ClaudeEngine).
          if (this.noteToolCompleted(thread, item)) thread.push({ type: 'idle', turnId })
        }
        break
      }
      case 'turn/completed': {
        if (thread === undefined) break
        const turn = params?.turn ?? {}
        const turnId = turn.id ?? params?.turnId
        // Only the turn that finished is cleared. A late notice for an earlier turn —
        // one a steer already replaced — must not clear the turn running now: that would
        // make the next input start a turn instead of steering the live one (#1513).
        thread.completedTurnId = turnId
        this.clearActiveTools(thread, turnId)
        if (turnId === undefined || thread.turnId === turnId) thread.turnId = undefined
        if (turnId !== undefined && thread.cancelledTurns?.delete(turnId)) {
          if (thread.pendingInterrupt?.turnId === turnId) {
            thread.pendingInterrupt.settle('completed')
            thread.pendingInterrupt = undefined
          }
          break
        }
        if (turn.status === 'failed') {
          const error = new Error(turn.error?.message ?? 'the turn failed')
          if (turn.error !== null && typeof turn.error === 'object') error.data = turn.error
          thread.push({ type: 'error', error, turnId })
        } else thread.push({ type: 'done', reason: 'stop', turnId })
        break
      }
      case 'turn/failed':
      case 'turn/cancelled': {
        if (thread === undefined) break
        const turnId = params?.turn?.id ?? params?.turnId
        const becameIdle = this.clearActiveTools(thread, turnId)
        if (turnId === undefined || thread.turnId === turnId) thread.turnId = undefined
        if (turnId !== undefined && thread.cancelledTurns?.delete(turnId)) {
          if (thread.pendingInterrupt?.turnId === turnId) {
            thread.pendingInterrupt.settle('completed')
            thread.pendingInterrupt = undefined
          }
          break
        }
        if (becameIdle) thread.push({ type: 'idle', ...(turnId === undefined ? {} : { turnId }) })
        break
      }
      case 'thread/closed': {
        if (thread !== undefined && this.clearActiveTools(thread)) thread.push({ type: 'idle' })
        break
      }
      case 'error': {
        if (thread !== undefined && params?.willRetry === false) {
          const turnId = params?.turnId
          if (this.clearActiveTools(thread, turnId)) thread.push({ type: 'idle', ...(turnId === undefined ? {} : { turnId }) })
        }
        break
      }
      case 'account/rateLimits/updated': {
        this.onQuotaUpdate?.(this.route, params)
        break
      }
      case 'thread/tokenUsage/updated': {
        // {total, last, modelContextWindow}: `last` is the request that just ran, and
        // its totalTokens is what the thread's context holds now (after a compaction,
        // what is left). `total` is cumulative across the thread and deduplicates
        // repeated or catch-up notifications so billed tokens are never double-counted.
        const last = params?.tokenUsage?.last
        if (thread === undefined || last === undefined) break
        if (params?.turnId !== undefined && thread.cancelledTurns?.has(params.turnId)) break
        const size = params.tokenUsage.modelContextWindow
        if (typeof last.totalTokens === 'number') thread.push({ type: 'context', used: last.totalTokens, ...(typeof size === 'number' ? { size } : {}), turnId: params?.turnId })
        const total = codexTotals(params?.tokenUsage?.total)
        if (thread.awaitingFirstPrompt === true) {
          if (total !== undefined) thread.lastTotal = total
          break
        }
        let step = last
        if (total !== undefined) {
          const prev = thread.lastTotal
          thread.lastTotal = total
          if (prev !== undefined) {
            const regressed = total.inputTokens < prev.inputTokens || total.outputTokens < prev.outputTokens
            if (!regressed) {
              const delta = {
                inputTokens: total.inputTokens - prev.inputTokens,
                outputTokens: total.outputTokens - prev.outputTokens,
                cachedInputTokens: Math.max(0, total.cachedInputTokens - prev.cachedInputTokens),
                cacheWriteInputTokens: Math.max(0, total.cacheWriteInputTokens - prev.cacheWriteInputTokens),
                reasoningOutputTokens: Math.max(0, total.reasoningOutputTokens - prev.reasoningOutputTokens),
              }
              if (delta.inputTokens === 0 && delta.outputTokens === 0 && delta.cachedInputTokens === 0 && delta.cacheWriteInputTokens === 0 && delta.reasoningOutputTokens === 0) {
                break
              }
              step = delta
            }
          }
        }
        const cached = step.cachedInputTokens ?? 0
        const cacheWrite = step.cacheWriteInputTokens ?? 0
        const totalInput = step.inputTokens ?? 0
        // Codex folds cached input into inputTokens; DSH counts cached buckets apart.
        const uncached = Math.max(0, totalInput - cached - (cached + cacheWrite <= totalInput ? cacheWrite : 0))
        if (uncached > 0 || cached > 0 || cacheWrite > 0 || (step.outputTokens ?? 0) > 0) {
          thread.push({
            type: 'usage',
            turnId: params?.turnId,
            usage: {
              inputTokens: uncached,
              outputTokens: step.outputTokens ?? 0,
              ...(cached > 0 ? { cacheReadTokens: cached } : {}),
              ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
              ...(step.reasoningOutputTokens ? { reasoningTokens: step.reasoningOutputTokens } : {}),
            },
          })
        }
        break
      }
      default: break
    }
  }

  // Server-initiated approval requests bridge to the approval tool.
  onRequest(method, params) {
    if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval' || method === 'execCommandApproval' || method === 'patchApproval') {
      const thread = [...this.threads.values()].find(entry => entry.threadId === params?.threadId)
      if (thread === undefined) return Promise.reject({ code: -32603, message: 'unknown thread' })
      // Only decline and cancel refuse: any other decision (an exec policy amendment, say) grants.
      const decisions = params?.availableDecisions ?? params?.decisions ?? ['accept', 'decline']
      if (params?.turnId !== undefined && thread.cancelledTurns?.has(params.turnId)) {
        return Promise.resolve({ decision: decisions.includes('cancel') ? 'cancel' : 'decline' })
      }
      const options = decisions.map(decision => ({ optionId: decision, kind: decision === 'accept' ? 'allow_once' : decision === 'acceptForSession' ? 'allow_always' : decision === 'decline' || decision === 'cancel' ? 'reject_once' : 'other', name: decision }))
      return new Promise((resolve) => {
        const reply = (decision) => resolve({ decision: decision ?? 'decline' })
        thread.push({
          type: 'permission', id: `perm-${Math.random().toString(36).slice(2)}`, reply,
          action: params?.reason ?? params?.command ?? 'The agent asks to run an action',
          changes: true,
          detail: detailText(params),
          // Commands can override the thread directory; only the server's resolved cwd counts.
          cwd: method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval' ? params?.cwd : thread?.cwd,
          options,
        })
      })
    }
    // Codex asks before every MCP tool call under `on-request`. A refusal reads as
    // "user rejected MCP tool call", so DS Bot's own loopback server is approved
    // here: toolsFor() already narrowed what the Bot may call. Other servers and
    // real form elicitations keep the refusal; they are not DS Bot's to approve.
    if (method === 'mcpServer/elicitation/request' && params?.serverName === MCP_SERVER && params?._meta?.codex_approval_kind === 'mcp_tool_call') {
      return Promise.resolve({ action: 'accept', content: null, _meta: null })
    }
    return Promise.reject({ code: -32601, message: `method not found: ${method}` })
  }

  async open(dshSessionId, { cwd, mcp, resumeId, resumeOnly = false, mode, instructions, model, review, ephemeral }) {
    const peer = await this.ensure()
    const prior = this.threads.get(dshSessionId)
    const created = prior === undefined || prior.dead
    const thread = this.threadFor(dshSessionId)
    if (resumeId !== undefined) thread.threadId = resumeId
    // Codex 0.166 reads `ThreadStartParams` from the top level and takes the MCP
    // servers from `config`; it drops unknown keys without a word. So the fields keep
    // their documented names: `sandbox`, `approvalPolicy`, and `config.mcp_servers`.
    // The team instructions belong to a new thread: a resumed one keeps the
    // instructions it was started with, and instruct() updates them later.
    const params = {
      cwd,
      ...(model && model !== 'default' ? { model } : {}),
      ...(mode ? { sandbox: mode, approvalPolicy: mode === 'danger-full-access' && !review ? 'never' : 'on-request' } : {}),
      ...teamMcpConfig(mcp),
    }
    if (thread.threadId !== undefined) {
      thread.awaitingFirstPrompt = true
      thread.lastTotal = undefined
      try {
        // thread/resume takes the same params, plus the thread id. The instructions it
        // was started with stay: they are not sent again here.
        await peer.request('thread/resume', { threadId: thread.threadId, ...params }, { timeout: 30_000 })
        thread.cwd = cwd
        thread.resumed = true
        return thread
      } catch {
        thread.awaitingFirstPrompt = false
        thread.lastTotal = undefined
        thread.threadId = undefined
        this.clearActiveTools(thread)
        if (resumeOnly) {
          if (created && this.threads.get(dshSessionId) === thread) this.threads.delete(dshSessionId)
          throw Object.assign(new Error('the saved local agent session could not be resumed'), { code: 'LOCAL_AGENT_SESSION_LOST' })
        }
      }
    }
    const resolvedInstructions = typeof instructions === 'function' ? instructions() : instructions
    const reply = await peer.request('thread/start', { ...params, ...(resolvedInstructions ? { developerInstructions: resolvedInstructions } : {}), ...(ephemeral ? { ephemeral: true } : {}) }, { timeout: 120_000 })
    thread.threadId = reply?.thread?.id ?? reply?.threadId
    thread.cwd = cwd
    thread.resumed = false
    thread.awaitingFirstPrompt = false
    thread.lastTotal = undefined
    return thread
  }

  // Forks an existing Codex thread via `thread/fork` (Codex app-server v2) so a
  // background task can inherit the parent thread's working context natively.
  // Caches `forkSupported = false` if an older Codex returns JSON-RPC -32601.
  async fork(sourceThreadId, newDshSessionId, { cwd, mcp, mode, instructions, model, review, ephemeral } = {}) {
    if (this.forkSupported === false || typeof sourceThreadId !== 'string' || sourceThreadId === '') return undefined
    const peer = await this.ensure()
    const params = {
      threadId: sourceThreadId,
      ...(cwd ? { cwd } : {}),
      ...(model && model !== 'default' ? { model } : {}),
      ...(mode ? { sandbox: mode, approvalPolicy: mode === 'danger-full-access' && !review ? 'never' : 'on-request' } : {}),
      ...teamMcpConfig(mcp),
      ...(instructions ? { developerInstructions: instructions } : {}),
      ...(ephemeral ? { ephemeral: true } : {}),
    }
    try {
      const reply = await peer.request('thread/fork', params, { timeout: 60_000 })
      const forkedId = reply?.thread?.id ?? reply?.threadId
      if (typeof forkedId !== 'string' || forkedId === '') return undefined
      this.forkSupported = true
      return { cliSessionId: forkedId }
    } catch (error) {
      if (error?.code === -32601) this.forkSupported = false
      return undefined
    }
  }

  // Follow-up instructions while a thread lives (Codex injects a developer item).
  // Returns `{ ok, unsupported }` so callers only advance promptHash once delivered.
  async instruct(thread, text) {
    if (text === '') return { ok: true }
    if (this.peer === undefined || thread?.threadId === undefined) return { ok: false, unsupported: false }
    try {
      await this.peer.request('thread/inject_items', { threadId: thread.threadId, items: [{ type: 'developerMessage', text }] }, { timeout: 15_000 })
      return { ok: true }
    } catch (error) {
      return { ok: false, unsupported: error?.code === -32601 }
    }
  }

  async waitForInterrupt(thread, signal) {
    signal?.throwIfAborted()
    const awaitBounded = async (promise) => {
      let timer
      let onAbort
      let timedOut = false
      try {
        await Promise.race([
          promise,
          new Promise((resolve, reject) => {
            onAbort = () => reject(signal.reason ?? new Error('aborted'))
            signal?.addEventListener('abort', onAbort, { once: true })
            timer = setTimeout(() => {
              timedOut = true
              resolve()
            }, this.cancelAckTimeoutMs)
          }),
        ])
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
      signal?.throwIfAborted()
      return timedOut
    }
    const starting = thread?.pendingStart
    if (starting !== undefined) {
      const startTimedOut = await awaitBounded(starting.waitPromise ?? starting.promise.catch(() => {}))
      if (startTimedOut && thread.pendingStart === starting) {
        // Never overlap a second `turn/start` onto a thread whose prior
        // `turn/start` RPC never replied: retire the thread so the adapter
        // recovers cleanly without state corruption.
        starting.aborted = true
        thread.pendingStart = undefined
        thread.dead = true
        throw Object.assign(new Error(`${this.engine.name} previous turn start timed out`), { code: 'LOCAL_AGENT_EXIT', cancelRecovery: true })
      }
    }
    const pending = thread?.pendingInterrupt
    if (pending !== undefined) {
      const timedOut = await awaitBounded(pending.promise)
      if (timedOut && thread.pendingInterrupt === pending) {
        pending.settle('timeout')
        thread.pendingInterrupt = undefined
      }
    }
    if (thread?.interruptFailed === true) {
      thread.interruptFailed = false
      thread.dead = true
      throw Object.assign(new Error(`${this.engine.name} did not acknowledge interrupt in time`), { code: 'LOCAL_AGENT_EXIT', cancelRecovery: true })
    }
  }

  async prompt(thread, blocks, { signal, effort, onBeforeSend, onDispatch } = {}) {
    await this.waitForInterrupt(thread, signal)
    const peer = await this.ensure()
    signal?.throwIfAborted()
    if (thread.dead === true || thread.forgotten === true) {
      throw Object.assign(new Error(`${this.engine.name} session closed`), { code: 'LOCAL_AGENT_EXIT' })
    }
    thread.awaitingFirstPrompt = false
    const startReleased = Promise.withResolvers()
    const start = { aborted: false, promise: undefined, waitPromise: undefined, release: () => startReleased.resolve() }
    // Keep the `turn/start` RPC pending even if `signal` aborts while it is on
    // the wire so we still learn `turnId` and send `turn/interrupt` instead of
    // orphaning an active turn on Codex. All start/abort state is scoped to
    // `start` so a late reply can never clobber a newer turn.
    const req = peer.request('turn/start', {
      threadId: thread.threadId,
      input: codexInput(blocks),
      // The app-server takes the level per turn and keeps it for the next ones.
      ...(effort === undefined ? {} : { effort }),
    }, {
      timeout: 0,
      onBeforeSend,
      onSent: onDispatch === undefined ? undefined : () => {
        if (start.aborted || signal?.aborted || thread.dead === true || thread.forgotten === true) return
        onDispatch()
      },
    })
    const handled = req.then((reply) => {
      const isCurrent = thread.pendingStart === start
      if (isCurrent) thread.pendingStart = undefined
      const turnId = reply?.turn?.id ?? reply?.id
      const wasAborted = start.aborted || signal?.aborted === true
      if (wasAborted || !isCurrent) {
        if (turnId !== undefined && thread.completedTurnId !== turnId && !thread.cancelledTurns?.has(turnId)) {
          if (thread.forgotten === true || thread.dead === true) {
            void this.peer?.request('turn/interrupt', { threadId: thread.threadId, turnId }, { timeout: 15_000 })?.catch(() => {})
          } else {
            void this.cancelTurnId(thread, turnId)
          }
        }
        return turnId
      }
      // Notifications in the response's stdout batch run before this continuation.
      thread.turnId = thread.completedTurnId === turnId || thread.cancelledTurns?.has(turnId) ? undefined : turnId
      return turnId
    }, (error) => {
      if (thread.pendingStart === start) thread.pendingStart = undefined
      throw error
    })
    start.promise = handled
    start.waitPromise = Promise.race([handled.catch(() => {}), startReleased.promise])
    thread.pendingStart = start
    handled.catch(() => {})
    if (signal === undefined) return await handled
    if (signal.aborted) {
      start.aborted = true
      throw signal.reason ?? new Error('aborted')
    }
    return await new Promise((resolve, reject) => {
      const onAbort = () => {
        start.aborted = true
        reject(signal.reason ?? new Error('aborted'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      handled.then(
        (value) => { signal.removeEventListener('abort', onAbort); resolve(value) },
        (error) => { signal.removeEventListener('abort', onAbort); reject(error) },
      )
    })
  }

  // Codex's app-server refuses a steer that does not name the turn it steers, and
  // a refused steer must reach the adapter: it starts a turn of its own instead of
  // dropping the user's answer. A thread with no live turn cannot be steered at all.
  canSteer(thread) {
    return thread?.turnId !== undefined
  }

  activateTurn(thread, turnId) {
    if (turnId === undefined || thread.cancelledTurns?.has(turnId)) return
    if (thread.pendingStart?.aborted === true) {
      void this.cancelTurnId(thread, turnId)
      return
    }
    if (thread.turnId !== turnId) {
      for (const [id, itemTurnId] of thread.activeTools) {
        if (itemTurnId !== turnId) thread.activeTools.delete(id)
      }
      thread.anonymousTools = 0
    }
    thread.awaitingFirstPrompt = false
    thread.turnId = turnId
    thread.pendingCompaction = false
    const cancelled = thread.compactionCancel
    thread.compactionCancel = undefined
    if (cancelled !== undefined) Promise.resolve(this.cancel(thread)).then(cancelled.resolve, cancelled.reject)
  }

  releaseCompaction(thread) {
    thread.pendingCompaction = false
    thread.compactionCancel?.resolve()
    thread.compactionCancel = undefined
  }

  // The thread's own compaction: a turn of its own, which ends with turn/completed.
  compact(thread, { signal } = {}) {
    if (this.peer === undefined) return false
    thread.awaitingFirstPrompt = false
    thread.turnId = undefined
    thread.pendingCompaction = true
    const needsWait = thread.pendingStart !== undefined || thread.pendingInterrupt !== undefined || thread.interruptFailed === true
    const startCompact = () => {
      if (this.peer === undefined) return Promise.reject(Object.assign(new Error(`${this.engine.name} exited`), { code: 'LOCAL_AGENT_EXIT' }))
      return this.peer.request('thread/compact/start', { threadId: thread.threadId }, { timeout: 30_000 })
    }
    const pending = needsWait
      ? this.waitForInterrupt(thread, signal).then(() => {
        signal?.throwIfAborted()
        if (thread.compactionCancel !== undefined) {
          this.releaseCompaction(thread)
          return
        }
        return startCompact()
      })
      : startCompact()
    void pending.catch(error => {
      this.releaseCompaction(thread)
      thread.push({ type: 'error', error })
    })
    return true
  }

  async steer(thread, input) {
    const expectedTurnId = thread?.turnId
    if (expectedTurnId === undefined) throw new Error('the turn this input steers has already ended')
    const blocks = Array.isArray(input) ? input : [{ type: 'text', text: input }]
    await this.peer?.request('turn/steer', { threadId: thread.threadId, expectedTurnId, input: codexInput(blocks) }, { timeout: 15_000 })
  }

  cancelTurnId(thread, turnId) {
    if (turnId === undefined) return thread.pendingInterrupt?.promise
    if (thread.cancelledTurns?.has(turnId)) return thread.pendingInterrupt?.promise
    thread.cancelledTurns ??= new Set()
    thread.cancelledTurns.add(turnId)
    if (thread.turnId === turnId) thread.turnId = undefined
    for (const event of thread.drainQueue?.() ?? []) {
      if (event?.turnId === turnId || event?.type === 'permission') {
        if (event?.type === 'permission') event.reply?.(null)
      } else {
        thread.push(event)
      }
    }
    thread.pendingInterrupt?.settle?.('completed')
    const barrier = Promise.withResolvers()
    let settled = false
    let timer
    const settle = (outcome = 'completed') => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (outcome !== 'completed') thread.interruptFailed = true
      if (thread.pendingInterrupt?.turnId === turnId) thread.pendingInterrupt = undefined
      barrier.resolve(outcome)
    }
    const rpc = this.peer?.request('turn/interrupt', { threadId: thread.threadId, turnId }, { timeout: 15_000 })
      ?.catch(() => { settle('failed') })
    if (rpc === undefined) {
      settle('failed')
      return
    }
    timer = setTimeout(() => settle('timeout'), this.cancelAckTimeoutMs)
    thread.pendingInterrupt = { turnId, promise: barrier.promise, settle }
    return barrier.promise
  }

  cancel(thread) {
    this.clearActiveTools(thread)
    if (thread.pendingCompaction) {
      thread.compactionCancel ??= Promise.withResolvers()
      return thread.compactionCancel.promise
    }
    const turnId = thread.turnId
    if (turnId === undefined) {
      if (thread.pendingStart !== undefined) thread.pendingStart.aborted = true
      return thread.pendingInterrupt?.promise
    }
    return this.cancelTurnId(thread, turnId)
  }

  hasPendingCancel(thread) {
    return thread !== undefined && (
      thread.pendingInterrupt !== undefined
      || thread.interruptFailed === true
      || thread.pendingStart?.aborted === true
      || thread.compactionCancel !== undefined
    )
  }

  // The adapter stopped reading this thread: a later open starts a new queue, or
  // the pump that waits on this one would swallow its first event.
  forget(dshSessionId) {
    const thread = this.threads.get(dshSessionId)
    if (thread !== undefined) {
      this.releaseCompaction(thread)
      this.clearActiveTools(thread)
      thread.pendingInterrupt?.settle?.('failed')
      thread.pendingInterrupt = undefined
      thread.interruptFailed = false
      thread.forgotten = true
      if (thread.pendingStart !== undefined) {
        thread.pendingStart.aborted = true
        thread.pendingStart.release?.()
      }
      thread.pendingStart = undefined
      thread.cancelledTurns?.clear()
    }
    this.threads.delete(dshSessionId)
  }

  async listModelsOnOwnPeer({ probe }) {
    const peer = await this.ensure({ probe })
    const reply = await peer.request('model/list', {}, { timeout: 30_000 })
    return (reply?.data ?? reply?.models ?? []).map((entry) => {
      const model = {
        id: String(entry.id ?? entry.model),
        name: String(entry.displayName ?? entry.name ?? entry.id ?? entry.model),
      }
      // The app-server advertises the levels each model takes. Its default is
      // left out on purpose: DSH would send it on every turn, and the level the
      // user set in their Codex config (model_reasoning_effort) would stop
      // applying. A Bot without a level of its own keeps the CLI's.
      const efforts = sortEfforts((entry.supportedReasoningEfforts ?? []).map(option => ({
        id: String(option.reasoningEffort ?? option),
        name: String(option.reasoningEffort ?? option),
        ...(option.description ? { description: String(option.description) } : {}),
      })))
      if (efforts.length === 0) return model
      return { ...model, reasoning: { efforts } }
    })
  }

  async listModels() {
    // Reuse an existing live peer if one is already running; otherwise probe in a
    // temporary process with probeEnv so a concurrent live session never inherits MISE_OFFLINE=1.
    if (this.peer !== undefined || this.starting !== undefined) {
      return this.listModelsOnOwnPeer({ probe: false })
    }
    const temp = new CodexEngine(this.route, this.engine, { findExecutable: this.findExecutable })
    this.probeEngines.add(temp)
    try {
      return await temp.listModelsOnOwnPeer({ probe: true })
    } finally {
      this.probeEngines.delete(temp)
      await temp.close({ forceKillAfterMs: PROBE_FORCE_KILL_AFTER_MS }).catch(() => {})
    }
  }

  trackClosing(promise) {
    const tracked = Promise.resolve(promise).catch(() => {})
    const prev = this.closing
    const combined = prev === undefined ? tracked : Promise.all([prev, tracked]).then(() => {})
    this.closing = combined
    combined.finally(() => {
      if (this.closing === combined) this.closing = undefined
    })
    return combined
  }

  async close({ forceKillAfterMs } = {}) {
    const probes = [...this.probeEngines]
    this.probeEngines.clear()
    for (const thread of this.threads.values()) {
      this.releaseCompaction(thread)
      this.clearActiveTools(thread)
      thread.pendingInterrupt?.settle?.('failed')
      thread.pendingInterrupt = undefined
      thread.interruptFailed = false
      if (thread.pendingStart !== undefined) thread.pendingStart.aborted = true
      thread.pendingStart = undefined
      thread.cancelledTurns?.clear()
      thread.dead = true
    }
    this.threads.clear()
    const child = this.child
    const peer = this.peer
    this.child = undefined
    this.peer = undefined
    this.starting = undefined
    peer?.close?.(new Error(`${this.engine.name} closed`))
    const waits = probes.map(engine => engine.close({ forceKillAfterMs }).catch(() => {}))
    if (child !== undefined) waits.push(closeChild(child, { forceKillAfterMs }))
    if (waits.length === 0) return this.closing
    return this.trackClosing(Promise.all(waits).then(() => {}))
  }
}

function destroyChildStreams(child) {
  try { child?.stdout?.removeAllListeners?.('data') } catch {}
  try { child?.stdout?.removeAllListeners?.('end') } catch {}
  for (const stream of [child?.stdin, child?.stdout, child?.stderr]) {
    if (stream == null) continue
    try { stream.destroy?.() } catch {}
  }
}

// Wait for `close`, `exit` (in case a grandchild inherited stdout and keeps
// the pipe open past process exit), or `error` (spawn failure), bounded by
// SIGTERM -> SIGKILL escalation plus a short post-kill grace window.
function closeChild(child, { forceKillAfterMs } = {}) {
  if (child === undefined || child === null) return Promise.resolve()
  if (child.exitCode != null || child.signalCode != null) {
    destroyChildStreams(child)
    return Promise.resolve()
  }
  const killAfterMs = forceKillAfterMs === undefined ? DEFAULT_FORCE_KILL_AFTER_MS : Math.max(0, forceKillAfterMs)
  const maxWaitMs = killAfterMs + POST_KILL_CLOSE_MS
  return new Promise((resolve) => {
    let settled = false
    let timer
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.off?.('close', finish)
      child.off?.('exit', finish)
      child.off?.('error', finish)
      destroyChildStreams(child)
      resolve()
    }
    child.once?.('close', finish)
    child.once?.('exit', finish)
    child.once?.('error', finish)
    timer = setTimeout(finish, maxWaitMs)
    try {
      if (child.stdin && !child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end()
    } catch {}
    terminateChild(child, forceKillAfterMs === undefined ? undefined : { forceKillAfterMs })
    if (child.exitCode != null || child.signalCode != null) finish()
  })
}

function toolItemId(item) {
  const id = item?.id
  if (typeof id === 'string' && id !== '') return id
  if (typeof id === 'number' && Number.isFinite(id)) return String(id)
  return undefined
}

function codexInput(blocks) {
  const out = []
  for (const block of blocks) {
    if (block.type === 'image') {
      const url = block.url ?? (block.data?.startsWith('data:') ? block.data : `data:${block.mediaType ?? block.mimeType ?? 'image/png'};base64,${block.data}`)
      out.push({ type: 'image', url })
    } else if ((block.text ?? '') !== '') {
      out.push({ type: 'text', text: block.text })
    }
  }
  return out.length > 0 ? out : [{ type: 'text', text: '' }]
}

const NON_ACTIVITY_ITEMS = new Set(['userMessage', 'user_message', 'developerMessage', 'developer_message', 'contextCompaction', 'context_compaction'])

export function unwrapShellCommand(raw) {
  if (Array.isArray(raw)) {
    if (raw.length >= 3 && /(?:^|\/)(?:ba|z|da|k)?sh$/.test(String(raw[0])) && /^-[a-z]*c$/i.test(String(raw[1]))) {
      return String(raw[2])
    }
    return raw.join(' ')
  }
  const text = String(raw ?? '').trim()
  const match = /^(?:\/\S+\/)?(?:ba|z|da|k)?sh\s+-[a-z]*c\s+([\s\S]+)$/i.exec(text)
  if (!match) return text
  const body = match[1].trim()
  if ((body.startsWith('"') && body.endsWith('"')) || (body.startsWith("'") && body.endsWith("'"))) {
    const quote = body[0]
    const inner = body.slice(1, -1)
    return quote === '"' ? inner.replace(/\\(["\\$`])/g, '$1') : inner.replace(/'\\''/g, "'")
  }
  return body
}

const activityOf = item => {
  const kind = item.type === 'commandExecution' ? unwrapShellCommand(item.command ?? 'command')
    : item.type === 'fileChange' ? 'edit'
      : item.type === 'mcpToolCall' ? (item.tool ?? 'tool')
        : (item.title ?? item.type)
  return String(kind).split('\n')[0].slice(0, 120)
}
const detailText = params => JSON.stringify(params ?? {})

function codexTotals(total) {
  if (total === null || typeof total !== 'object') return undefined
  if (typeof total.inputTokens !== 'number' && typeof total.outputTokens !== 'number') return undefined
  return {
    inputTokens: Math.max(0, total.inputTokens ?? 0),
    outputTokens: Math.max(0, total.outputTokens ?? 0),
    cachedInputTokens: Math.max(0, total.cachedInputTokens ?? 0),
    cacheWriteInputTokens: Math.max(0, total.cacheWriteInputTokens ?? 0),
    reasoningOutputTokens: Math.max(0, total.reasoningOutputTokens ?? 0),
  }
}
