// The Claude Code engine: one process per session, stream-json both ways.
// stdin takes user/control JSON messages; stdout streams the assistant's
// events until a `result` ends the turn.
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { cleanEnv, findEngineExecutableForLaunch, spawnAgent, terminateChild, withLoopbackNoProxy } from './discover.js'
import { isMetaToolCall } from './engines.js'
import { lineSplitter } from './lines.js'

// Claude Code tools that only read; the rest may change files or run something.
const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'WebFetch', 'WebSearch', 'TodoWrite', 'NotebookRead'])
// Stop reasons that end an assistant message without expecting a tool result
// or automatic continuation (note: `max_tokens` triggers Claude Code's
// `max_output_tokens_recovery` continuation in the same turn).
const TERMINAL_STOP_REASONS = new Set(['end_turn', 'stop_sequence', 'refusal', 'model_context_window_exceeded'])
// Grace window after a definitive end-of-message signal (`message_stop` or terminal `stop_reason`)
// before completing a turn when stream-json never emits `result` (#2382).
// Kept long enough that late `result` events (including errors) are not cut off.
const DEFAULT_RESULT_GRACE_MS = 30_000
// Fallback quiet window when neither `stream_event` nor `stop_reason` is available.
const DEFAULT_RESULT_FALLBACK_MS = 60_000
// Upper bound on waiting for the CLI's `control_response` to an `mcp_reconnect`
// request (#3347): an older CLI that cannot answer control requests never
// responds, and without a deadline team tools would look "reconnecting" for the
// rest of the session.
const DEFAULT_MCP_RECONNECT_TIMEOUT_MS = 10_000
const DEFAULT_CANCEL_ACK_TIMEOUT_MS = 3_000
// On Windows, CreateProcessW caps total command-line length at 32K chars (and .cmd shims at 8K);
// pass long appended system prompts via `--append-system-prompt-file` to stay well below OS limits.
const DEFAULT_SYSTEM_FILE_THRESHOLD = process.platform === 'win32' ? 4_000 : 64_000
const DEFAULT_FORCE_KILL_AFTER_MS = 5_000
const POST_KILL_CLOSE_MS = 250

function closeClaudeChild(child) {
  if (child === undefined || child === null) return undefined
  if (child.exitCode != null || child.signalCode != null) return undefined
  terminateChild(child)
  if (child.exitCode != null || child.signalCode != null) return undefined
  if (typeof child.once !== 'function' || !Number.isSafeInteger(child.pid) || child.pid <= 0) return undefined
  return new Promise((resolve) => {
    let settled = false
    let timer
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.off?.('exit', finish)
      child.off?.('close', finish)
      child.off?.('error', finish)
      resolve()
    }
    child.once('exit', finish)
    child.once('close', finish)
    child.once('error', finish)
    timer = setTimeout(finish, DEFAULT_FORCE_KILL_AFTER_MS + POST_KILL_CLOSE_MS)
    timer.unref?.()
    if (child.exitCode != null || child.signalCode != null) finish()
  })
}

export class ClaudeEngine {
  constructor(route, engine, {
    findExecutable,
    onQuotaUpdate,
    systemFileThreshold = DEFAULT_SYSTEM_FILE_THRESHOLD,
    resultGraceMs = DEFAULT_RESULT_GRACE_MS,
    resultFallbackMs = DEFAULT_RESULT_FALLBACK_MS,
    mcpReconnectTimeoutMs = DEFAULT_MCP_RECONNECT_TIMEOUT_MS,
    cancelAckTimeoutMs = DEFAULT_CANCEL_ACK_TIMEOUT_MS,
  } = {}) {
    this.route = route
    this.engine = engine
    this.findExecutable = findExecutable
    this.onQuotaUpdate = onQuotaUpdate
    this.systemFileThreshold = systemFileThreshold
    this.resultGraceMs = resultGraceMs
    this.resultFallbackMs = resultFallbackMs
    this.mcpReconnectTimeoutMs = mcpReconnectTimeoutMs
    this.cancelAckTimeoutMs = cancelAckTimeoutMs
    this.noPromptFile = false
    this.noPartialMessages = false
    this.noHookEvents = false
    this.noAddDir = false
    this.noDisallowedTools = false
    this.forkSupported = undefined
    this.sessions = new Map()
    this.closingChildren = new Set()
  }

  trackClosing(promise) {
    if (promise === undefined || promise === null) return undefined
    const tracked = Promise.resolve(promise).catch(() => {})
    this.closingChildren.add(tracked)
    tracked.finally(() => { this.closingChildren.delete(tracked) })
    return tracked
  }

  // A live process holds its own event queue; the adapter drains it.
  open(dshSessionId, { cwd, resumeId, forkSession = false, system, mode, mcp, model, extraDirs, env }) {
    let session = this.sessions.get(dshSessionId)
    if (session !== undefined && session.dead) session = undefined
    if (session === undefined) {
      session = new ClaudeSession(this, dshSessionId)
      this.sessions.set(dshSessionId, session)
    }
    return session.start({ cwd, resumeId, forkSession, system, mode, mcp, model, extraDirs, env })
  }

  prompt(session, blocks, options) {
    return session.prompt(blocks, options)
  }

  canSteer(session) {
    return session.running === true
  }

  // Same contract as AcpEngine.toolRunning: a tool call of the running prompt
  // has started and has no tool_result yet, or the CLI is retrying the API.
  toolRunning(session) {
    return session?.running === true
      && !session.dead
      && !session.retired
      && (session.pendingToolUses.size > 0 || session.awaitingToolResult || session.retryingApi === true)
  }

  // While a tool_use waits for its tool_result the CLI never reads stdin: the
  // loopback MCP response it blocks on is the only way out, so anything written
  // there in that window is silently lost (#1170: an ask_user answer rides the
  // same step as the conclusion tool result and always reaches stdin before the
  // HTTP response unblocks the CLI). Permission and hook waits are excepted:
  // the control protocol answers them over stdin, so the CLI must keep reading.
  steerDropsInput(session) {
    return session?.running === true
      && !session.dead
      && !session.retired
      && (session.pendingToolUses.size > 0 || session.awaitingToolResult)
      && session.pendingPermissions.size === 0
      && session.pendingHooks.size === 0
  }

  steer(session, input) {
    return session.steer(input)
  }

  cancel(session) {
    session.cancel()
  }

  hasPendingCancel(session) {
    return session !== undefined && (session.pendingCancel !== undefined || (session.cancelledPrompts ?? 0) > 0)
  }

  compact(session) {
    return session.compact()
  }

  // The adapter stopped reading this session. A process takes its model and tool
  // server when it starts, so it leaves too; a later open resumes the CLI session.
  forget(dshSessionId, { expectedSession } = {}) {
    const current = this.sessions.get(dshSessionId)
    if (expectedSession !== undefined && current !== expectedSession) {
      return expectedSession.kill?.()
    }
    this.sessions.delete(dshSessionId)
    return current?.kill()
  }

  async listModels() {
    return ['default', 'opus', 'sonnet', 'haiku'].map(id => ({ id, name: id === 'default' ? 'CLI default' : id }))
  }

  async close() {
    for (const session of this.sessions.values()) session.kill()
    this.sessions.clear()
    while (this.closingChildren.size > 0) {
      const batch = [...this.closingChildren]
      await Promise.allSettled(batch)
      if (batch.every(entry => this.closingChildren.has(entry))) break
    }
  }
}

class ClaudeSession {
  constructor(engine, dshSessionId) {
    this.engine = engine
    this.dshSessionId = dshSessionId
    this.events = []
    this.waiters = []
    this.dead = false
    this.deadDuringCancel = false
    this.retired = false
    this.pendingPrompts = 0
    this.cancelledPrompts = 0
    this.pendingCancel = undefined
    this.settledTurn = false
    this.idWaiters = []
    this.turnCalls = new Set()
    this.pendingToolUses = new Set()
    this.pendingPermissions = new Set()
    this.pendingHooks = new Set()
    this.awaitingToolResult = false
    this.retryingApi = false
    this.compacting = false
    this.inMessage = false
    this.lastMessageId = null
    this.messageHasToolUse = false
    this.messageStopReason = null
    this.messageStopped = false
    this.turnSawStreamEvent = false
    this.turnHasAssistantOutput = false
    this.turnUsage = undefined
    this.resultTimer = undefined
  }

  emit(event) {
    const waiter = this.waiters.shift()
    if (waiter !== undefined) waiter(event)
    else this.events.push(event)
  }
  next() {
    if (this.events.length > 0) return Promise.resolve(this.events.shift())
    return new Promise(resolve => this.waiters.push(resolve))
  }

  write(message) {
    try { this.child?.stdin.write(`${JSON.stringify(message)}\n`) } catch {
      if (this.cancelledPrompts > 0) this.deadDuringCancel = true
      this.dead = true
    }
  }

  async start({ cwd, resumeId, forkSession = false, system, mode, mcp, model, extraDirs, env }) {
    if (this.child !== undefined) return this
    let bin = findEngineExecutableForLaunch(this.engine.engine, this.engine.findExecutable)
    if (bin instanceof Promise) {
      bin = await bin
      if (this.dead) throw Object.assign(new Error(`${this.engine.engine.name} closed while starting`), { code: 'LOCAL_AGENT_EXIT' })
      if (this.child !== undefined) return this
    }
    if (bin === undefined) throw Object.assign(new Error(`${this.engine.engine.name} is not installed`), { code: 'NO_ADAPTER' })
    this.engine.bin = bin
    // Fixture scripts in tests ride in spec.args ahead of the real CLI flags.
    // The stream-json formats only exist in print mode: without `--print` the
    // CLI starts an interactive session and never speaks this protocol.
    const args = [...(this.engine.engine.args ?? []), '--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose']
    if (!this.engine.noPartialMessages) {
      args.push('--include-partial-messages')
      this.usedPartialMessages = true
    }
    if (!this.engine.noHookEvents) {
      args.push('--include-hook-events')
      this.usedHookEvents = true
    }
    if (resumeId !== undefined) {
      if (forkSession === true && this.engine.forkSupported === false) {
        // Never silently resume the parent conversation when a fork was requested but unsupported.
        this.forkUnsupported = true
        this.dead = true
        throw Object.assign(new Error(`${this.engine.engine.name} does not support --fork-session`), { code: 'LOCAL_AGENT_EXIT' })
      }
      args.push('--resume', resumeId)
      if (forkSession === true) {
        args.push('--fork-session')
        this.usedForkSession = true
      }
    }
    if (system !== undefined) {
      const threshold = this.engine.systemFileThreshold ?? DEFAULT_SYSTEM_FILE_THRESHOLD
      if (!this.engine.noPromptFile && system.length > threshold) {
        const dir = mkdtempSync(join(tmpdir(), 'dsb-claude-sys-'))
        this.systemPromptDir = dir
        this.usedPromptFile = true
        this.onProcessExit = () => { this.cleanupSystemFile() }
        process.once('exit', this.onProcessExit)
        try {
          try { chmodSync(dir, 0o700) } catch {}
          const promptFile = join(dir, 'system-prompt.txt')
          writeFileSync(promptFile, system, { flag: 'wx', mode: 0o600 })
          args.push('--append-system-prompt-file', promptFile)
        } catch (error) {
          this.cleanupSystemFile()
          throw error
        }
      } else {
        args.push('--append-system-prompt', system)
      }
    }
    if (mode !== undefined) args.push('--permission-mode', mode)
    if (model !== undefined && model !== 'default') args.push('--model', model)
    // Print mode has no one to ask: without a prompt tool a call that needs
    // permission is refused outright. `stdio` sends it here as a
    // control_request, which becomes the Bot's approval card.
    args.push('--permission-prompt-tool', 'stdio')
    // Print mode has no interactive TTY: hide Claude Code's built-in
    // AskUserQuestion tool so the model uses DS Bot's MCP ask_user card (or
    // plain text) instead of hitting a silent "user did not answer" failure (#3315).
    if (!this.engine.noDisallowedTools) {
      args.push('--disallowedTools', 'AskUserQuestion')
      this.usedDisallowedTools = true
    }
    this.hasMcp = mcp !== undefined
    if (mcp !== undefined) {
      args.push('--mcp-config', JSON.stringify({
        mcpServers: { dsbot: { type: 'http', url: mcp.url, headers: { Authorization: `Bearer ${mcp.token}` } } },
      }))
      // DS Bot's own team tools need no approval, as for a model-backed Bot:
      // toolsFor() already narrowed what this Bot may call.
      args.push('--allowedTools', 'mcp__dsbot')
    }
    this.resumeId = resumeId
    cwd = resolve(cwd ?? process.cwd())
    if (!this.engine.noAddDir && Array.isArray(extraDirs) && extraDirs.length > 0) {
      const seenDirs = new Set([process.platform === 'win32' ? cwd.toLowerCase() : cwd])
      for (const rawDir of extraDirs) {
        if (typeof rawDir !== 'string' || rawDir.trim() === '') continue
        const resolvedDir = resolve(rawDir)
        const key = process.platform === 'win32' ? resolvedDir.toLowerCase() : resolvedDir
        if (seenDirs.has(key)) continue
        seenDirs.add(key)
        args.push('--add-dir', resolvedDir)
        this.usedAddDir = true
      }
    }
    // A resumed conversation may restore a shell directory we cannot observe.
    this.cwd = resumeId === undefined ? cwd : undefined
    let child
    try {
      const baseEnv = this.engine.engine.env ?? this.engine.env ?? {}
      const specEnv = cleanEnv(env !== undefined && env !== null ? { ...baseEnv, ...env } : baseEnv)
      child = this.child = spawnAgent(bin, args, {
        // Team tools ride a loopback HTTP MCP server. Bun-backed claude.exe
        // routes even 127.0.0.1 through HTTP_PROXY/HTTPS_PROXY unless loopback
        // is excluded, so the dsbot server looks unreachable (ECONNREFUSED) and
        // the tools stay dead for the process's life (#3347).
        env: mcp !== undefined ? withLoopbackNoProxy(specEnv) : specEnv,
        cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      this.dead = true
      this.cleanupSystemFile()
      throw error
    }
    // stderr is not part of the protocol, but it is where a CLI that cannot
    // start says why; its tail goes into the error the turn shows.
    let stderr = ''
    const detectStderrFlags = () => {
      if (this.cliSessionId !== undefined) return
      // Older Claude CLI builds without `--append-system-prompt-file` reject it before init.
      if (this.usedPromptFile === true && /unknown option.*append-system-prompt-file|unrecognized option.*append-system-prompt-file/i.test(stderr)) {
        this.engine.noPromptFile = true
        this.promptFileUnsupported = true
      }
      if (this.usedPartialMessages === true && /unknown option.*include-partial-messages|unrecognized option.*include-partial-messages/i.test(stderr)) {
        this.engine.noPartialMessages = true
        this.cliFlagUnsupported = true
      }
      if (this.usedHookEvents === true && /unknown option.*include-hook-events|unrecognized option.*include-hook-events/i.test(stderr)) {
        this.engine.noHookEvents = true
        this.cliFlagUnsupported = true
      }
      if (this.usedAddDir === true && /unknown option.*add-dir|unrecognized option.*add-dir/i.test(stderr)) {
        this.engine.noAddDir = true
        this.cliFlagUnsupported = true
      }
      if (this.usedDisallowedTools === true && /unknown option.*disallowed-?tools|unrecognized option.*disallowed-?tools/i.test(stderr)) {
        this.engine.noDisallowedTools = true
        this.cliFlagUnsupported = true
      }
      if (this.usedForkSession === true && /unknown option.*fork-session|unrecognized option.*fork-session/i.test(stderr)) {
        this.engine.forkSupported = false
        this.forkUnsupported = true
      }
      // Claude Code deletes old conversations; resuming one that is gone exits
      // before init with this line on stderr.
      if (this.resumeId !== undefined && /no conversation found/i.test(stderr)) this.resumeMissing = true
    }
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      stderr = `${stderr}${chunk}`.slice(-4_000)
      detectStderrFlags()
    })
    const fail = (message) => Object.assign(
      new Error(stderr.trim() === '' ? message : `${message}: ${stderr.trim().split('\n').slice(-5).join(' ')}`),
      { code: 'LOCAL_AGENT_EXIT' },
    )
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', lineSplitter(line => this.onLine(line)))
    // Writing to a CLI that has already exited fails asynchronously on stdin,
    // not on the child: without this listener the host dies with an unhandled
    // stream error. The failure goes into the session queue instead.
    child.stdin.on('error', (error) => {
      if (this.retired) return
      detectStderrFlags()
      this.cancelResultTimer()
      this.clearMcpReconnect()
      if (this.cancelledPrompts > 0) this.deadDuringCancel = true
      this.dead = true
      this.settleCancel({ reset: true })
      const failure = fail(`${this.engine.engine.name} stopped reading input: ${error.message}`)
      if (this.deadDuringCancel) failure.cancelRecovery = true
      this.rejectStart?.(failure)
      this.rejectStart = undefined
      this.emit({ type: 'error', error: failure })
    })
    child.on('error', (error) => {
      if (this.retired) return
      this.cancelResultTimer()
      this.clearMcpReconnect()
      if (this.cancelledPrompts > 0) this.deadDuringCancel = true
      this.dead = true
      this.settleCancel({ reset: true })
      this.cleanupSystemFile()
      const failure = fail(`${this.engine.engine.name} could not start: ${error.message}`)
      if (this.deadDuringCancel) failure.cancelRecovery = true
      this.rejectStart?.(failure)
      this.rejectStart = undefined
      this.emit({ type: 'error', error: failure })
    })
    child.on('exit', () => {
      detectStderrFlags()
      this.cancelResultTimer()
      this.clearMcpReconnect()
      if (this.cancelledPrompts > 0) this.deadDuringCancel = true
      this.dead = true
      this.settleCancel({ reset: true })
    })
    // Wait for `close` (after stdout/stderr drain) before deciding whether to
    // synthesize completion or fail, so a buffered `result` line is never raced.
    child.on('close', (code, signal) => {
      detectStderrFlags()
      this.cancelResultTimer()
      this.clearMcpReconnect()
      if (this.cancelledPrompts > 0) this.deadDuringCancel = true
      this.dead = true
      this.settleCancel({ reset: true })
      this.cleanupSystemFile()
      if (this.retired || (this.pendingPrompts === 0 && this.settledTurn)) {
        for (const resolve of this.idWaiters.splice(0)) resolve(this.cliSessionId)
        return
      }
      if (code === 0 && signal === null && this.pendingPrompts > 0 && this.canFinishWithoutResult()) {
        for (const resolve of this.idWaiters.splice(0)) resolve(this.cliSessionId)
        this.finishWithoutResult({ retireChild: false })
        return
      }
      for (const resolve of this.idWaiters.splice(0)) resolve(undefined)
      this.pendingPrompts = 0
      this.running = false
      const failure = fail(`${this.engine.engine.name} exited ${signal === null ? `with code ${code}` : `on ${signal}`}`)
      if (this.deadDuringCancel) failure.cancelRecovery = true
      this.emit({ type: 'error', error: failure })
    })
    // The CLI sends `system/init` only once the first message arrives on stdin,
    // and this engine writes that message after start resolves: waiting for init
    // here would deadlock every turn. A spawned process counts as started; a CLI
    // that cannot start reports it through 'error' instead.
    this.started = new Promise((resolve, reject) => {
      this.rejectStart = reject
      child.once('spawn', () => { this.rejectStart = undefined; resolve() })
    })
    return this.started.then(() => this)
  }

  onLine(line) {
    if (this.retired) return
    let event
    try { event = JSON.parse(line) } catch { return }
    switch (event?.type) {
      case 'system':
        // Any system event (e.g. api_retry, hook_started, hook_progress, status)
        // means the CLI is still active; disarm fallback until a terminal point.
        this.cancelResultTimer()
        if (event.subtype === 'init') {
          this.cliSessionId = event.session_id
          if (typeof event.cwd === 'string' && isAbsolute(event.cwd)) this.cwd = event.cwd
          this.model = event.model
          this.checkTeamMcp(event)
          for (const resolve of this.idWaiters.splice(0)) resolve(this.cliSessionId)
        } else if (event.subtype === 'compact_boundary') {
          this.compacting = false
          this.emit({ type: 'compaction', status: 'completed' })
          this.maybeScheduleResultFallback()
        } else if (event.subtype === 'status' && event.status === 'compacting') {
          this.compacting = true
          this.emit({ type: 'compaction', status: 'started' })
        } else if (event.subtype === 'status' && this.compacting) {
          this.compacting = false
          this.maybeScheduleResultFallback()
        } else if (event.subtype === 'hook_started') {
          this.pendingHooks.add(event.hook_id ?? event.uuid ?? 'hook')
        } else if (event.subtype === 'hook_response') {
          if (event.hook_id !== undefined || event.uuid !== undefined) this.pendingHooks.delete(event.hook_id ?? event.uuid)
          else this.pendingHooks.clear()
          this.maybeScheduleResultFallback()
        } else if (event.subtype === 'api_retry') {
          this.retryingApi = true
        }
        break
      case 'stream_event': {
        if (event.parent_tool_use_id != null || this.cancelledPrompts > 0) break
        const wasRetrying = this.retryingApi
        this.retryingApi = false
        if (wasRetrying && !this.engine.toolRunning(this)) this.emit({ type: 'idle' })
        this.turnSawStreamEvent = true
        const inner = event.event
        switch (inner?.type) {
          case 'message_start':
            this.cancelResultTimer()
            this.inMessage = true
            this.messageHasToolUse = false
            this.messageStopReason = null
            this.messageStopped = false
            this.recordTurnUsage(inner.message?.usage)
            break
          case 'content_block_start':
            this.cancelResultTimer()
            if (inner.content_block?.type === 'tool_use') {
              this.messageHasToolUse = true
              this.turnHasAssistantOutput = false
            }
            break
          case 'content_block_delta':
          case 'content_block_stop':
            this.cancelResultTimer()
            break
          case 'message_delta':
            this.cancelResultTimer()
            if (typeof inner.delta?.stop_reason === 'string') this.messageStopReason = inner.delta.stop_reason
            this.recordTurnUsage(inner.usage)
            this.maybeScheduleResultFallback()
            break
          case 'message_stop':
            this.inMessage = false
            this.messageStopped = true
            this.maybeScheduleResultFallback()
            break
          default: break
        }
        break
      }
      case 'assistant': {
        const topLevel = event.parent_tool_use_id == null
        // Each response carries its usage, and what it read plus what it wrote is
        // what the context holds now. A subagent's (parent_tool_use_id) is its own.
        const usage = event.message?.usage
        const wasRetrying = topLevel && this.retryingApi
        if (topLevel) {
          this.retryingApi = false
          this.cancelResultTimer()
          const msgId = typeof event.message?.id === 'string' && event.message.id !== '' ? event.message.id : null
          if (msgId !== null && msgId !== this.lastMessageId) {
            this.lastMessageId = msgId
            if (!this.inMessage) {
              this.messageHasToolUse = false
              this.messageStopReason = null
            }
          }
          if (typeof event.message?.stop_reason === 'string') this.messageStopReason = event.message.stop_reason
        }
        if (this.cancelledPrompts > 0) break
        if (usage !== undefined && topLevel) {
          if (typeof event.message?.id === 'string' && event.message.id !== '') this.turnCalls.add(event.message.id)
          this.recordTurnUsage(usage)
          const used = ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'output_tokens'].reduce((sum, key) => sum + (usage[key] ?? 0), 0)
          if (used > 0) this.emit({ type: 'context', used })
        }
        for (const block of event.message?.content ?? []) {
          if (block.type === 'text') this.emit({ type: 'text', text: block.text ?? '' })
          else if (block.type === 'thinking') this.emit({ type: 'thought', text: block.thinking ?? '' })
          else if (block.type === 'tool_use') {
            // Shells, subagents and custom tools may change cwd without reporting it.
            if (!READ_TOOLS.has(block.name)) this.cwd = undefined
            const team = String(block.name ?? '').startsWith('mcp__dsbot__')
            // The CLI's own discovery plumbing (search_tool/use_tool and friends) is
            // noise in the user's chat: a transient status, not an activity line.
            const meta = !team && isMetaToolCall({ name: block.name })
            this.emit({ type: meta ? 'status' : 'activity', text: meta ? 'Working…' : `▸ ${claudeActivity(block)}`, ...(team ? { team: true } : {}) })
          }
        }
        if (topLevel) {
          this.noteAssistantBlocks(event.message?.content)
          if (wasRetrying && !this.engine.toolRunning(this)) this.emit({ type: 'idle' })
        }
        break
      }
      case 'user': {
        if (event.parent_tool_use_id != null) break
        const content = event.message?.content
        if (!Array.isArray(content)) break
        const hadOpenTool = this.pendingToolUses.size > 0 || this.awaitingToolResult
        let sawToolResult = false
        for (const block of content) {
          if (block?.type === 'tool_result') {
            sawToolResult = true
            this.cancelResultTimer()
            if (typeof block.tool_use_id === 'string') this.pendingToolUses.delete(block.tool_use_id)
            this.awaitingToolResult = false
            this.messageHasToolUse = false
            this.messageStopReason = null
          }
        }
        // Once the last open tool completes, restore the normal idle window and
        // clear any stale tool indicator (same as AcpEngine on terminal tool_call_update).
        if (sawToolResult && hadOpenTool && this.cancelledPrompts === 0 && !this.engine.toolRunning(this)) {
          this.emit({ type: 'idle' })
        }
        break
      }
      case 'control_request': {
        const request = event.request ?? {}
        if (request.subtype === 'can_use_tool') {
          this.cancelResultTimer()
          const requestId = event.request_id
          const tool = request.tool_name ?? 'tool'
          // Defense-in-depth (#3315): if an older or fallback CLI still routes
          // built-in AskUserQuestion through can_use_tool, deny it directly
          // instead of showing an approval card or returning empty answers.
          if (tool === 'AskUserQuestion') {
            this.write({
              type: 'control_response',
              response: {
                subtype: 'success',
                request_id: requestId,
                response: {
                  behavior: 'deny',
                  message: this.hasMcp
                    ? 'AskUserQuestion is unavailable in headless mode. Use the ask_user tool (mcp__dsbot__ask_user) if available, or ask the user directly in plain text.'
                    : 'AskUserQuestion is unavailable in headless mode. Ask the user directly in plain text.',
                },
              },
            })
            break
          }
          if (this.cancelledPrompts > 0) {
            this.write({
              type: 'control_response',
              response: {
                subtype: 'success',
                request_id: requestId,
                response: { behavior: 'deny', message: 'The turn was interrupted.' },
              },
            })
            break
          }
          if (requestId !== undefined) this.pendingPermissions.add(requestId)
          this.emit({
            type: 'permission', id: requestId, cwd: this.cwd,
            reply: (optionId) => {
              if (requestId !== undefined) this.pendingPermissions.delete(requestId)
              if (optionId === 'allow' && !READ_TOOLS.has(tool)) this.cwd = undefined
              this.write({
                type: 'control_response',
                response: { subtype: 'success', request_id: requestId, response: optionId === 'allow' ? { behavior: 'allow', updatedInput: request.input ?? {} } : { behavior: 'deny', message: 'The user denied this action.' } },
              })
            },
            action: `Run ${tool}`,
            detail: JSON.stringify(request),
            changes: !READ_TOOLS.has(tool),
            options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }, { optionId: 'deny', kind: 'reject_once', name: 'Deny' }],
          })
        }
        break
      }
      case 'control_response':
        this.checkMcpReconnectResponse(event)
        break
      case 'rate_limit_event': {
        this.engine.onQuotaUpdate?.(this.engine.route, event.rate_limit_info ?? event)
        break
      }
      case 'result':
        this.cancelResultTimer()
        if (this.pendingPrompts === 0) break
        if (this.cancelledPrompts > 0) {
          this.resetTurnState()
          this.pendingPrompts = Math.max(0, this.pendingPrompts - 1)
          this.cancelledPrompts = Math.min(this.pendingPrompts, this.cancelledPrompts - 1)
          this.running = this.pendingPrompts > 0
          if (this.pendingPrompts === 0) {
            this.settledTurn = true
            this.pendingPermissions.clear()
          }
          if (this.cancelledPrompts === 0) this.settleCancel()
          break
        }
        // A resume of a conversation the CLI no longer has ends at once, before
        // init and with no turn.
        if (this.resumeId !== undefined && this.cliSessionId === undefined && event.is_error === true && (event.num_turns ?? 0) === 0) {
          this.resumeMissing = true
          this.pendingPrompts = 0
          this.settledTurn = true
          this.running = false
          // It exits next and reads no more input.
          this.dead = true
          this.emit({ type: 'error', error: Object.assign(new Error(`${this.engine.engine.name} no longer has this conversation`), { code: 'LOCAL_AGENT_EXIT' }) })
          break
        }
        {
          // modelUsage names each model's window; the session's own model decides.
          const models = Object.entries(event.modelUsage ?? {})
          const size = (models.find(([name]) => name === this.model) ?? models.toSorted((a, b) => (b[1]?.contextWindow ?? 0) - (a[1]?.contextWindow ?? 0))[0])?.[1]?.contextWindow
          if (typeof size === 'number' && size > 0) this.emit({ type: 'context', size })
        }
        const observedCalls = this.turnCalls.size
        this.resetTurnState()
        this.pendingPrompts -= 1
        this.running = this.pendingPrompts > 0
        if (this.pendingPrompts === 0) {
          this.settledTurn = true
          this.pendingPermissions.clear()
        }
        const calls = positiveInt(event.num_turns) ?? (observedCalls > 0 ? observedCalls : undefined)
        const errorText = typeof event.result === 'string' && event.result.trim() !== ''
          ? event.result
          : Array.isArray(event.errors) && event.errors.length > 0
            ? event.errors.join('; ')
            : 'the agent failed'
        this.emit(event.is_error === true
          ? { type: 'error', error: new Error(errorText) }
          : { type: 'done', reason: 'stop', usage: usageOf(event.usage, calls) })
        break
      default: break
    }
  }

  // The init event says what became of the dsbot MCP server the CLI was
  // launched with: `mcp_servers` is a list of `{ name, status }` with no error
  // text. `connected` and `pending` (a cached tool list connects lazily on
  // first use) are healthy; `failed` means the session would run its whole
  // life without team tools, because the CLI never retries a startup failure
  // on its own (#3347). So a `failed` dsbot server gets one `mcp_reconnect`
  // control request — a server the CLI could not reach during the startup
  // window is often reachable the moment init arrives — and the verdict waits
  // for the matching `control_response` instead of warning before the outcome
  // is known. Old CLIs that report no mcp_servers list give nothing to act on.
  checkTeamMcp(event) {
    if (this.hasMcp !== true) return
    const servers = Array.isArray(event.mcp_servers) ? event.mcp_servers : undefined
    if (servers === undefined) return
    const dsbot = servers.find(server => server?.name === 'dsbot')
    if (dsbot !== undefined && (dsbot.status === 'connected' || dsbot.status === 'pending')) return
    if (dsbot?.status === 'failed') {
      // One reconnect attempt per process: repeated init frames with `failed`
      // (a CLI can re-report init) neither resend nor repeat their statuses.
      if (this.mcpReconnectSent !== true) {
        this.mcpReconnectSent = true
        this.pendingMcpReconnectId = `dsb-mcp-reconnect-${this.dshSessionId}`
        this.write({
          type: 'control_request',
          request_id: this.pendingMcpReconnectId,
          request: { subtype: 'mcp_reconnect', serverName: 'dsbot' },
        })
        // Old CLIs never answer control requests at all: bound the wait so
        // "reconnecting" cannot hang forever, and unref the timer so a pending
        // verdict alone never keeps the host process alive.
        const timeout = this.engine.mcpReconnectTimeoutMs
        if (Number.isFinite(timeout) && timeout > 0) {
          this.mcpReconnectTimer = setTimeout(() => {
            this.mcpReconnectTimer = undefined
            if (this.pendingMcpReconnectId === undefined) return
            this.pendingMcpReconnectId = undefined
            this.warnMcpUnavailable('the CLI never answered the reconnect request')
          }, timeout)
          this.mcpReconnectTimer.unref?.()
        }
        this.emit({ type: 'status', text: '… Team tools reconnecting: Claude Code is being asked to reconnect its dsbot MCP server' })
      }
      return
    }
    // While a reconnect control_request is still in flight, do not let an
    // intermediate init frame without `dsbot` preemptively declare failure.
    if (this.pendingMcpReconnectId !== undefined) return
    // A dsbot entry absent from the list never loaded at all (a skipped or
    // invalid config): a reconnect has nothing to reconnect, so this is the
    // only kind of failure that warns before any reconnect attempt finishes.
    if (this.mcpUnavailableWarned !== true) {
      this.mcpUnavailableWarned = true
      this.emit({ type: 'status', text: '⚠ Team tools unavailable: Claude Code did not connect its dsbot MCP server' })
    }
  }

  // The CLI answers our `mcp_reconnect` control request with a
  // `control_response` carrying the same request_id and a `success`/`error`
  // subtype. Only then is the verdict in: success closes the loop quietly (the
  // reconnecting status already showed), error produces the single visible
  // diagnostic with the CLI's real error text (#3347). A response for any
  // other request (a permission answer, another control flow) must not consume
  // the pending reconnect.
  checkMcpReconnectResponse(event) {
    const response = event.response
    if (response === null || typeof response !== 'object') return
    if (response.request_id === undefined || response.request_id !== this.pendingMcpReconnectId) return
    this.clearMcpReconnect()
    if (response.subtype === 'success') {
      this.emit({ type: 'status', text: '✓ Team tools reconnected: Claude Code connected its dsbot MCP server' })
      return
    }
    // Any non-success answer (documented: `error`) means the team tools stay dead.
    const error = typeof response.error === 'string' && response.error.trim() !== ''
      ? response.error.trim().split('\n')[0].slice(0, 120)
      : undefined
    this.warnMcpUnavailable(error)
  }

  // One visible diagnostic per process, whichever way the failure was learned:
  // the CLI's own error text goes in parentheses when there is one.
  warnMcpUnavailable(reason) {
    if (this.mcpUnavailableWarned === true) return
    this.mcpUnavailableWarned = true
    const detail = typeof reason === 'string' && reason !== '' ? ` (${reason})` : ''
    this.emit({ type: 'status', text: `⚠ Team tools unavailable: Claude Code did not connect its dsbot MCP server${detail}` })
  }

  // The reconnect wait ends on its verdict, its timeout, or the end of the
  // process (exit/close/error/kill/retire): whichever comes first clears both
  // the correlation id and the deadline timer.
  clearMcpReconnect() {
    this.pendingMcpReconnectId = undefined
    if (this.mcpReconnectTimer !== undefined) {
      clearTimeout(this.mcpReconnectTimer)
      this.mcpReconnectTimer = undefined
    }
  }

  recordTurnUsage(usage) {
    if (usage === undefined || usage === null || typeof usage !== 'object') return
    const prev = this.turnUsage ?? {}
    const cacheRead = usage.cache_read_input_tokens ?? prev.cache_read_input_tokens
    const cacheWrite = usage.cache_creation_input_tokens ?? prev.cache_creation_input_tokens
    this.turnUsage = {
      input_tokens: usage.input_tokens ?? prev.input_tokens ?? 0,
      output_tokens: usage.output_tokens ?? prev.output_tokens ?? 0,
      ...(cacheRead ? { cache_read_input_tokens: cacheRead } : {}),
      ...(cacheWrite ? { cache_creation_input_tokens: cacheWrite } : {}),
    }
  }

  resetTurnState() {
    this.cancelResultTimer()
    this.turnCalls.clear()
    this.pendingToolUses.clear()
    this.pendingHooks.clear()
    this.awaitingToolResult = false
    this.retryingApi = false
    this.inMessage = false
    this.lastMessageId = null
    this.messageHasToolUse = false
    this.messageStopReason = null
    this.messageStopped = false
    this.turnSawStreamEvent = false
    this.turnHasAssistantOutput = false
    this.turnUsage = undefined
  }

  noteAssistantBlocks(blocks) {
    let sawToolUse = false
    let sawText = false
    for (const block of blocks ?? []) {
      if (block.type === 'text' && typeof block.text === 'string' && block.text !== '') {
        sawText = true
      } else if (block.type === 'tool_use') {
        sawToolUse = true
        this.messageHasToolUse = true
        this.turnHasAssistantOutput = false
        if (typeof block.id === 'string' && block.id !== '') this.pendingToolUses.add(block.id)
        else this.awaitingToolResult = true
      }
    }
    if (!sawToolUse && sawText) this.turnHasAssistantOutput = true
    this.maybeScheduleResultFallback()
  }

  canFinishWithoutResult() {
    if (this.pendingPrompts === 0 || this.retired) return false
    if (!this.turnHasAssistantOutput) return false
    if ((this.inMessage && !TERMINAL_STOP_REASONS.has(this.messageStopReason)) || this.messageHasToolUse) return false
    if (this.messageStopReason !== null && !TERMINAL_STOP_REASONS.has(this.messageStopReason)) return false
    if (this.pendingToolUses.size > 0 || this.awaitingToolResult) return false
    if (this.pendingPermissions.size > 0 || this.pendingHooks.size > 0 || this.compacting || this.retryingApi) return false
    return true
  }

  cancelResultTimer() {
    if (this.resultTimer !== undefined) {
      clearTimeout(this.resultTimer)
      this.resultTimer = undefined
    }
  }

  maybeScheduleResultFallback() {
    this.cancelResultTimer()
    if (this.dead || !this.canFinishWithoutResult()) return
    const definitive = this.messageStopped || TERMINAL_STOP_REASONS.has(this.messageStopReason)
    if (!definitive && this.turnSawStreamEvent) return
    const delay = definitive
      ? (this.engine.resultGraceMs ?? DEFAULT_RESULT_GRACE_MS)
      : (this.engine.resultFallbackMs ?? DEFAULT_RESULT_FALLBACK_MS)
    if (!(delay > 0)) return
    this.resultTimer = setTimeout(() => {
      this.resultTimer = undefined
      if (this.dead || !this.canFinishWithoutResult()) return
      this.finishWithoutResult({ retireChild: true })
    }, delay)
    this.resultTimer.unref?.()
  }

  // Some Claude Code runs emit the full assistant reply and never emit the
  // closing `result` line (#2382). Complete the turn with the output already
  // streamed and retire the wedged child so the next turn resumes cleanly.
  finishWithoutResult({ retireChild }) {
    if (this.pendingPrompts === 0) return
    if (retireChild) this.clearMcpReconnect()
    this.pendingPrompts = 0
    this.settledTurn = true
    const observedCalls = this.turnCalls.size
    const calls = observedCalls > 0 ? observedCalls : undefined
    const usage = usageOf(this.turnUsage, calls)
    this.resetTurnState()
    this.pendingPermissions.clear()
    this.running = false
    let closing
    if (retireChild) {
      this.retired = true
      this.dead = true
      this.cleanupSystemFile()
      for (const resolve of this.idWaiters.splice(0)) resolve(this.cliSessionId)
      const child = this.child
      this.child = undefined
      closing = this.engine.trackClosing(closeClaudeChild(child))
    }
    this.emit({ type: 'done', reason: 'stop', usage })
    return closing
  }

  // The CLI reports its session id with `system/init`, which arrives after
  // start() resolved: callers that must persist it wait here.
  whenSessionId() {
    if (this.cliSessionId !== undefined) return Promise.resolve(this.cliSessionId)
    if (this.dead) return Promise.resolve(undefined)
    return new Promise(resolve => { this.idWaiters.push(resolve) })
  }

  settleCancel({ reset = false } = {}) {
    if (reset) {
      if (this.cancelledPrompts > 0) {
        this.pendingPrompts = Math.max(0, this.pendingPrompts - this.cancelledPrompts)
        this.cancelledPrompts = 0
        this.running = this.pendingPrompts > 0
      }
    }
    const pending = this.pendingCancel
    if (pending !== undefined) {
      this.pendingCancel = undefined
      pending.resolve()
    }
  }

  async waitForCancel(signal) {
    signal?.throwIfAborted()
    const pending = this.pendingCancel
    if (pending === undefined || this.cancelledPrompts === 0) return
    let timer
    let onAbort
    let timedOut = false
    try {
      await Promise.race([
        pending.promise,
        new Promise((resolve, reject) => {
          onAbort = () => reject(signal.reason ?? new Error('aborted'))
          signal?.addEventListener('abort', onAbort, { once: true })
          timer = setTimeout(() => {
            timedOut = true
            resolve()
          }, this.engine.cancelAckTimeoutMs)
        }),
      ])
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    if (timedOut && this.cancelledPrompts > 0) {
      // stream-json carries no per-turn correlation ID on `result` lines;
      // multiplexing a new prompt onto a wedged child whose interrupted result
      // may still arrive later would permanently desync turn framing. Retire
      // the child so the adapter resumes cleanly via `cliSessionId`.
      this.retired = true
      this.kill()
      throw Object.assign(new Error(`${this.engine.engine.name} did not acknowledge cancel in time`), { code: 'LOCAL_AGENT_EXIT', cancelRecovery: true })
    }
    if (this.dead) {
      throw Object.assign(new Error(`${this.engine.engine.name} exited while cancelling`), { code: 'LOCAL_AGENT_EXIT', cancelRecovery: true })
    }
    signal?.throwIfAborted()
  }

  async prompt(blocks, { signal, onBeforeSend, onDispatch } = {}) {
    await this.waitForCancel(signal)
    if (this.dead || this.retired) {
      throw Object.assign(
        new Error(`${this.engine.engine.name} exited`),
        { code: 'LOCAL_AGENT_EXIT', ...(this.deadDuringCancel ? { cancelRecovery: true } : {}) },
      )
    }
    signal?.throwIfAborted()
    if (this.pendingPrompts === 0) {
      this.resetTurnState()
    } else {
      this.cancelResultTimer()
      this.inMessage = false
      this.messageHasToolUse = false
      this.messageStopReason = null
      this.messageStopped = false
      this.turnHasAssistantOutput = false
    }
    this.pendingPrompts += 1
    this.settledTurn = false
    this.running = true
    onBeforeSend?.()
    this.write({ type: 'user', message: { role: 'user', content: claudeContent(blocks) } })
    if (!this.dead && !signal?.aborted) onDispatch?.()
  }

  steer(input) {
    return this.prompt(Array.isArray(input) ? input : [{ type: 'text', text: input }])
  }

  // `/compact` in stream-json runs the CLI's own compaction and ends with a result.
  compact() {
    void this.prompt([{ type: 'text', text: '/compact' }]).catch((error) => {
      this.emit({ type: 'error', error })
    })
    return true
  }

  cancel() {
    this.cancelResultTimer()
    if (this.pendingPrompts <= this.cancelledPrompts) return
    this.cancelledPrompts = this.pendingPrompts
    this.pendingCancel ??= Promise.withResolvers()
    for (const event of this.events.splice(0)) {
      if (event?.type === 'permission') event.reply?.(null)
    }
    // The documented interrupt asks the turn to stop cleanly.
    this.write({ type: 'control_request', request: { subtype: 'interrupt' } })
  }

  cleanupSystemFile() {
    if (this.onProcessExit !== undefined) {
      process.off('exit', this.onProcessExit)
      this.onProcessExit = undefined
    }
    const dir = this.systemPromptDir
    if (dir === undefined) return
    this.systemPromptDir = undefined
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }

  kill() {
    this.cancelResultTimer()
    this.clearMcpReconnect()
    this.dead = true
    this.settleCancel({ reset: true })
    this.cleanupSystemFile()
    const child = this.child
    this.child = undefined
    return this.engine.trackClosing(closeClaudeChild(child))
  }
}

export function claudeActivity(block) {
  const name = block.name ?? 'tool'
  const input = block.input !== null && typeof block.input === 'object' ? block.input : {}
  if (/^(?:Agent|Task)$/i.test(name)) {
    const kind = [input.subagent_type, input.subagentType].find(value => typeof value === 'string' && value.trim() !== '')?.trim().slice(0, 48)
    const detail = [input.description, input.prompt].find(value => typeof value === 'string' && value.trim() !== '')?.replace(/\s+/g, ' ').trim().slice(0, 120)
    const head = kind ? `Subagent (${kind})` : 'Subagent'
    return detail ? `${head}: ${detail}` : head
  }
  const command = input.command ?? input.cmd
  const detail = typeof command === 'string' && command.trim() !== ''
    ? `\`${command.trim().slice(0, 160)}\``
    : [input.description, input.file_path, input.path, input.pattern, input.url, input.query]
      .find(value => typeof value === 'string' && value.trim() !== '')?.trim().slice(0, 120)
  return detail ? `${name} ${detail}` : name
}

function claudeContent(blocks) {
  const out = []
  for (const block of blocks) {
    if (block.type === 'image') {
      out.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: block.mediaType ?? block.mimeType ?? 'image/png',
          data: block.data,
        },
      })
    } else if ((block.text ?? '') !== '') {
      out.push({ type: 'text', text: block.text })
    }
  }
  return out.length > 0 ? out : [{ type: 'text', text: '' }]
}

const positiveInt = value => (Number.isSafeInteger(value) && value > 0 ? value : undefined)

const usageOf = (usage, calls) => (usage === undefined ? undefined : {
  inputTokens: usage.input_tokens ?? 0,
  outputTokens: usage.output_tokens ?? 0,
  ...(usage.cache_read_input_tokens ? { cacheReadTokens: usage.cache_read_input_tokens } : {}),
  ...(usage.cache_creation_input_tokens ? { cacheWriteTokens: usage.cache_creation_input_tokens } : {}),
  ...(calls !== undefined && calls > 1 ? { calls } : {}),
})
