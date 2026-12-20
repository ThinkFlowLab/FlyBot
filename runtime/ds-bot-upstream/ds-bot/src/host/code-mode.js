import { AsyncLocalStorage } from 'node:async_hooks'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import z from '@deepseek-ai/schemastery'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { NativeToolExecutor } from '@deepseek-ai/dsh-tool-executor-native'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline, executeToolBatch } from '@deepseek-ai/dsh-tools/pipeline'

import { parseScriptCall, ScriptCallError } from './code-mode/parser.js'
import {
  TOP_LEVEL_ONLY_TOOLS,
  buildBindings,
  isDirectTool,
  isProgramTool,
  renderDeltaBindings,
  renderScriptSdk,
} from './code-mode/sdk-gen.js'
import { preflightScript } from './code-mode/preflight.js'
import { dryRunScript } from './code-mode/dry-run.js'
import { ScriptWorkerPool } from './code-mode/sandbox-host.js'
import { DEFAULT_CPU_MS, DEFAULT_HEAP_BYTES, DEFAULT_STACK_BYTES } from './code-mode/protocol.js'
import { NestedToolDispatcher, MAX_CONCURRENT_DISPATCH } from './code-mode/dispatcher.js'
import {
  DEFAULT_SHARED_TEXT_BUDGET,
  DEFAULT_TOOL_ECHO_BUDGET,
  ScriptOutputLedger,
} from './code-mode/output.js'
import { DEFAULT_FOREGROUND_WAIT_MS, ScriptRunManager } from './code-mode/manager.js'

export const name = 'ds-bot-code-mode'
export const inject = ['tools', 'systemPrompt']
export const VALID_CODE_MODES = new Set(['off', 'hybrid', 'script', 'code-only'])

// Tracks the chain of active `run_code` execution hooks along the current async call
// stack (including nested subagent runs spawned inside a `run_code` call) so approval
// waits pause only the initiating run(s), never unrelated scripts in the same session.
const activeRunApprovalScope = new AsyncLocalStorage()

export const Config = z.object({
  mode: z.union([z.const('hybrid'), z.const('script'), z.const('code-only')]).default('hybrid'),
  maxResultChars: z.natural().min(256),
  sharedTextBudget: z.natural().min(256).default(DEFAULT_SHARED_TEXT_BUDGET),
  toolEchoBudget: z.natural().min(256).default(DEFAULT_TOOL_ECHO_BUDGET),
  foregroundWaitMs: z.natural().min(1000).default(DEFAULT_FOREGROUND_WAIT_MS),
  foldMcpInHybrid: z.boolean().default(true),
  dryRunPreflight: z.boolean().default(true),
  dryRunTimeoutMs: z.natural().min(50).default(500),
  strictScriptDirectCalls: z.boolean().default(false),
  heapBytes: z.natural().min(8 * 1024 * 1024).default(DEFAULT_HEAP_BYTES),
  cpuMs: z.natural().min(50).default(DEFAULT_CPU_MS),
  maxConcurrentTools: z.natural().min(1).default(MAX_CONCURRENT_DISPATCH),
})

export {
  isProgramTool,
  isDirectTool,
  renderScriptSdk,
  renderDeltaBindings,
  parseScriptCall,
  ScriptCallError,
}

// Keep a compatibility export for tests/callers inspecting truncation directly.
export function capResultText(text, maxChars) {
  const chars = Array.from(String(text ?? ''))
  const budget = Math.max(0, Math.floor(maxChars))
  if (chars.length <= budget) return String(text ?? '')
  let omitted = chars.length
  let marker
  let kept
  let previous
  do {
    previous = omitted
    marker = `\n[code-mode: ${omitted} characters omitted. Filter in code and return only what is needed instead of raw dumps.]\n`
    kept = Math.max(0, budget - marker.length)
    omitted = chars.length - kept
  } while (omitted !== previous)
  if (kept === 0) return Array.from(marker).slice(0, budget).join('')
  const head = Math.ceil(kept * 0.7)
  const tail = kept - head
  return chars.slice(0, head).join('') + marker + (tail > 0 ? chars.slice(-tail).join('') : '')
}

export function renderCompactSdk(tools, mode = 'hybrid') {
  return renderScriptSdk(tools, { mode, includeGuidance: true })
}

const RUN_CODE_DESCRIPTION = [
  'Execute JavaScript with top-level `await` in an isolated sandbox to orchestrate multiple tool calls, loops, branches, and parallel reads in one turn.',
  'Only values passed to `text()`, `console.*`, `image()`, `notify()`, or returned from the script reach you; intermediate tool outputs stay inside the script.',
  'Pass multiline file bodies, patches, or scripts via the `inputs` object or leading/interleaved `// @input: name <<\'TAG\'` blocks and read them as `inputs.<name>`.',
  'Prefix `// @script: {"startInBackground": true}` to launch a long job immediately and inspect or stop it later with `wait_for_script`.',
].join(' ')

const WAIT_FOR_SCRIPT_DESCRIPTION = 'Observe, check status of, or stop a running `run_code` script by its `toolCallId` (supports unambiguous ID prefixes). Use `action: "wait"` (default) to wait for completion or progress, `"status"` for an immediate snapshot, or `"kill"` to cancel the script and its active calls.'

function formatFailureMessage(err, statementAt) {
  let message = err?.message || String(err ?? 'Script execution failed')
  if (err?.position?.line !== undefined && typeof statementAt === 'function') {
    const stmt = statementAt(err.position.line)
    if (stmt) {
      const [first, ...rest] = message.split('\n')
      message = [first, `  at: ${stmt}`, ...rest].join('\n')
    }
  }
  if (err?.settled && !err.toolUseId) {
    message += `\n  after ${err.settled.label} (call #${err.settled.ordinal}) settled`
  }
  return message
}

function shapeDispatchLog(ctx, payload) {
  if (typeof ctx.waterfall !== 'function') return Promise.resolve(payload.content)
  try {
    return Promise.resolve(ctx.waterfall('tools/ptc-dispatch-log', payload, () => payload.content))
      .catch(() => payload.content)
  } catch {
    return Promise.resolve(payload.content)
  }
}

function createProgramToolSet(ctx, input, { mode, filterTools }) {
  const tools = ctx.tools
  return {
    dispose() {},
    view(scope) {
      if (scope !== input.agent) return new Map()
      let admitted = input.toolSet?.view(scope)
      if (admitted === undefined) {
        // DSH 0.2.2 fallback when `input.toolSet` is omitted. DSH 0.2.3 replaces
        // `definitions`/`executable`/`toolSet` with composable roots and `toolStep`,
        // where `tools.getAll(scope)` returns only the selected root's model-facing
        // entries (e.g. `run_code`), not program bindings. Fail closed rather than
        // approximating bindings from `getAll()` until code-mode migrates to 0.2.3 roots.
        if (typeof tools?.definitions !== 'function' || typeof tools?.executable !== 'function') {
          return new Map()
        }
        admitted = new Map(
          tools.definitions(scope)
            .filter(tool => tools.executable(tool.name, scope) === tool)
            .map(tool => [tool.name, tool]),
        )
      }
      let entries = [...admitted].filter(([toolName]) => toolName !== 'run_code' && toolName !== 'wait_for_script')
      if (mode === 'hybrid' || mode === 'script') {
        entries = entries.filter(([, tool]) => isProgramTool(tool, mode))
      }
      if (typeof filterTools === 'function') {
        const allowed = new Set(filterTools(entries.map(([, tool]) => tool)).map(tool => tool.name))
        entries = entries.filter(([toolName]) => allowed.has(toolName))
      }
      return new Map(entries)
    },
  }
}

function capResultContent(result, maxChars) {
  if (!result || !Array.isArray(result.content)) return result
  const textBlocks = result.content.filter(block => block?.type === 'text')
  if (textBlocks.length === 0) return result
  const joined = textBlocks.map(block => String(block.text ?? '')).join('\n')
  if (Array.from(joined).length <= maxChars) return result
  const nonText = result.content.filter(block => block?.type !== 'text')
  return {
    ...result,
    content: [{ type: 'text', text: capResultText(joined, maxChars) }, ...nonText],
  }
}

export class CodeModeExecutor {
  constructor(ctx, config = {}, options = {}) {
    this.ctx = ctx
    const parsed = Config(config)
    // Legacy `maxResultChars` overrides `sharedTextBudget` when explicitly supplied.
    this.config = {
      ...parsed,
      sharedTextBudget: parsed.maxResultChars ?? parsed.sharedTextBudget,
    }
    this.filterTools = typeof options.filterTools === 'function' ? options.filterTools : undefined
    this.filterConnectorTools = typeof options.filterConnectorTools === 'function' ? options.filterConnectorTools : undefined
    this.redactSecrets = typeof options.redactSecrets === 'function' ? options.redactSecrets : (s => s)
    this.getUnloadedPacks = typeof options.getUnloadedPacks === 'function' ? options.getUnloadedPacks : (() => [])
    this.logDir = options.logDir ?? join(tmpdir(), 'ds-bot-script-logs')
    this.native = new NativeToolExecutor(ctx)
    this.workerPool = options.workerPool ?? new ScriptWorkerPool({ idleTtlMs: 30_000 })
    this.ownsWorkerPool = options.workerPool === undefined
    this.manager = options.manager ?? new ScriptRunManager({
      foregroundWaitMs: this.config.foregroundWaitMs,
      onBackgroundComplete: options.onBackgroundComplete,
      onNotify: options.onNotify,
    })
    this.ownsManager = options.manager === undefined
    this.liveApprovalHooks = new Set()
    this.activeApprovalHooks = new Map()
    this.activeCallApprovalHooks = new Map()
    this.activeSignalApprovalHooks = new Map()
    this.activeLocalApprovalWaits = new Map()

    this.runCodeTool = this.#createRunCodeTool()
    this.waitForScriptTool = this.#createWaitForScriptTool()

    this.pipeline = new ToolExecutionPipeline(ctx, {
      get: (toolName, scope, toolSet) => {
        if (toolName === 'run_code') return this.runCodeTool
        if (toolName === 'wait_for_script') return this.waitForScriptTool
        return ctx.tools.executable(toolName, scope, toolSet)
      },
      reject: (toolName, nested) => {
        if (nested) {
          if (toolName === 'run_code' || toolName === 'wait_for_script') {
            return {
              code: 'CODE_MODE_RECURSION',
              message: `${toolName} cannot be called inside a running script.`,
            }
          }
          return undefined
        }
        if (toolName === 'run_code' || toolName === 'wait_for_script') return undefined
        if (this.config.mode === 'code-only') {
          return {
            code: 'UNKNOWN_TOOL',
            message: `Tool "${toolName}" is not directly callable in code-only mode. Call it inside run_code via tools.${toolName}(args).`,
          }
        }
        if (this.config.mode === 'script' && this.config.strictScriptDirectCalls) {
          if (!TOP_LEVEL_ONLY_TOOLS.has(toolName)) {
            return {
              code: 'UNKNOWN_TOOL',
              message: `Tool "${toolName}" is bound inside run_code in script mode. Call it via tools.${toolName}(args) inside run_code.`,
            }
          }
        }
        return undefined
      },
    })

    // Keep executor tool names known to systemPrompt tool-order sorting without leaking schemas to unselected scopes.
    if (typeof ctx.systemPrompt?.tools === 'function') {
      this._disposeToolOrder = ctx.systemPrompt.tools(({ scope }) => {
        if (ctx.tools.selectExecutor(scope) !== this) return { schemas: [], knownNames: [] }
        return { schemas: [], knownNames: ['run_code', 'wait_for_script'] }
      })
    }

    // Pause active script foreground wait timers while a nested call waits on user approval
    // (both DSH `approval/request` waterfall waits and DS Bot's direct-local approval waits).
    if (typeof ctx.on === 'function') {
      this._disposeApproval = ctx.on('approval/request', async (request, next) => {
        const scoped = this.#resolveScopedApprovalHooks({
          callId: request?.callId,
          signal: request?.signal,
        })
        if (scoped.size === 0) return next()
        const paused = []
        try {
          for (const hook of scoped) {
            hook.pause()
            paused.push(hook)
          }
          return await next()
        } finally {
          for (const hook of paused) {
            try { hook.resume() } catch {}
          }
        }
      }, { prepend: true })
      this._disposeLocalApproval = ctx.on('ds-bot/local-approval-wait', (event) => {
        if (!event || typeof event !== 'object') return
        const { id, action, callId, signal } = event
        if (typeof id !== 'string' || id === '') return
        if (action === 'pause') {
          if (this.activeLocalApprovalWaits.has(id)) return
          const matched = this.#resolveScopedApprovalHooks({ callId, signal })
          if (matched.size === 0) return
          const paused = new Set()
          try {
            for (const hook of matched) {
              hook.pause()
              paused.add(hook)
            }
          } catch (error) {
            for (const hook of paused) {
              try { hook.resume() } catch {}
            }
            throw error
          }
          if (paused.size > 0) this.activeLocalApprovalWaits.set(id, paused)
          return
        }
        if (action === 'resume') {
          const paused = this.activeLocalApprovalWaits.get(id)
          if (!paused) return
          this.activeLocalApprovalWaits.delete(id)
          for (const hook of paused) {
            try { hook.resume() } catch {}
          }
        }
      })
    }

    this.sections = [{
      name: 'tools:code-mode',
      order: typeof ctx.systemPrompt?.getSectionOrder === 'function'
        ? ctx.systemPrompt.getSectionOrder('TOOLS_SDK')
        : 5000,
      interpolate: false,
      text: tools => {
        const visible = this.filterTools ? this.filterTools(tools) : tools
        return renderScriptSdk(visible, {
          mode: this.config.mode,
          includeGuidance: true,
          foldMcpInHybrid: this.config.foldMcpInHybrid,
        })
      },
    }]
  }

  #bindSignalHooks(signal, entries) {
    if (!signal || !Array.isArray(entries) || entries.length === 0) return () => {}
    const token = [...entries]
    let set = this.activeSignalApprovalHooks.get(signal)
    if (set === undefined) this.activeSignalApprovalHooks.set(signal, set = new Set())
    set.add(token)
    return () => {
      set.delete(token)
      if (set.size === 0) this.activeSignalApprovalHooks.delete(signal)
    }
  }

  #resolveScopedApprovalHooks({ callId, signal } = {}) {
    const matched = new Set()
    const addEntries = (entries) => {
      if (!entries) return
      for (const entry of entries) {
        if (entry?.executor === this && this.liveApprovalHooks.has(entry.hook)) {
          matched.add(entry.hook)
        }
      }
    }
    addEntries(activeRunApprovalScope.getStore())
    if (typeof callId === 'string' && callId !== '') {
      addEntries(this.activeCallApprovalHooks.get(callId))
    }
    if (signal !== undefined && signal !== null) {
      const tokens = this.activeSignalApprovalHooks.get(signal)
      if (tokens) {
        for (const token of tokens) addEntries(token)
      }
    }
    return matched
  }

  #releaseHookWaits(hook) {
    for (const [waitId, paused] of this.activeLocalApprovalWaits) {
      if (!paused.delete(hook)) continue
      try { hook.resume() } catch {}
      if (paused.size === 0) this.activeLocalApprovalWaits.delete(waitId)
    }
  }

  #runCodeSchema() {
    return {
      name: 'run_code',
      description: RUN_CODE_DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          code: {
            type: 'string',
            description: 'JavaScript program with top-level await. Optional leading `// @script: {"startInBackground": true}` and leading/interleaved `// @input: name <<\'TAG\'` blocks are supported.',
          },
          inputs: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: 'Optional named raw strings exposed as read-only `inputs.<name>` inside `code` to avoid JS string escaping for multiline patches, file bodies, or commands.',
          },
          description: {
            type: 'string',
            description: 'Optional short one-line summary of what this script does.',
          },
        },
        required: ['code'],
        additionalProperties: false,
      },
    }
  }

  programToolSet(input, { hybrid = true, mode } = {}) {
    return createProgramToolSet(this.ctx, input, {
      mode: mode ?? (hybrid ? 'hybrid' : 'code-only'),
      filterTools: this.filterTools,
    })
  }

  #waitForScriptSchema() {
    return {
      name: 'wait_for_script',
      description: WAIT_FOR_SCRIPT_DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          toolCallId: {
            type: 'string',
            description: 'The toolCallId of the running run_code call (exact ID or unambiguous prefix).',
          },
          action: {
            type: 'string',
            enum: ['wait', 'status', 'kill'],
            description: '"wait" (default) waits up to the foreground window, "status" returns immediately, "kill" stops the script and its active calls.',
          },
        },
        required: ['toolCallId'],
        additionalProperties: false,
      },
    }
  }

  #createRunCodeTool() {
    const self = this
    return defineTool({
      name: 'run_code',
      description: RUN_CODE_DESCRIPTION,
      parameters: {
        code: { type: 'string', required: true, description: 'JavaScript program with top-level await.' },
        inputs: { type: 'object', additionalProperties: true, description: 'Optional raw string inputs exposed as inputs.<name>.' },
        description: { type: 'string', description: 'Optional short one-line summary of the script.' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => {
          if (value && Array.isArray(value.blocks)) return value.blocks
          if (value && Array.isArray(value.logs)) return [{ type: 'text', text: value.logs.join('\n') }]
          return [{ type: 'text', text: String(value ?? '') }]
        },
      },
      async execute(args, exec) {
        const sessionId = exec.agent?.session?.id ?? exec.agent?.id ?? 'default'
        const cwd = exec.agent?.session?.header?.cwd ?? process.cwd()

        // 1. Parse raw directives (`// @script:`, `// @input:`) + JSON `inputs`.
        let parsed
        try {
          parsed = parseScriptCall(args?.code, args?.inputs)
        } catch (error) {
          if (error instanceof ScriptCallError) {
            throw new Error(`${error.message}\nThe script did not run; no tool was called.`)
          }
          throw error
        }

        // 2. Snapshot admitted program tools and build deterministic bindings.
        const programToolSet = self.programToolSet({ agent: exec.agent, toolSet: exec.toolSet }, {
          mode: self.config.mode,
        })
        const admittedMap = programToolSet.view(exec.agent)
        const admittedDefs = [...admittedMap.values()]
        const admittedSchemas = typeof self.ctx.tools?.schemas === 'function' && exec.agent !== undefined
          ? self.ctx.tools.schemas(exec.agent, programToolSet)
          : admittedDefs.map(def => ({ name: def.name, description: def.description, parameters: def.parameters }))
        const schemaByName = new Map(admittedSchemas.map(s => [s.name, s]))
        const bindings = buildBindings(admittedSchemas, self.config.mode)
        const unloadedPacks = self.getUnloadedPacks(sessionId)

        // 3. Zero-side-effect static preflight + taint-tracking dry-run oracle.
        const topLevelTools = self.config.mode === 'code-only'
          ? new Set(['run_code', 'wait_for_script'])
          : TOP_LEVEL_ONLY_TOOLS
        const check = preflightScript({
          code: parsed.code,
          bindings,
          toolSchemas: schemaByName,
          topLevelTools,
          unloadedPacks,
        })
        if (!check.ok) {
          throw new Error(check.message)
        }
        if (self.config.dryRunPreflight && typeof self.workerPool.runDryRun === 'function') {
          const oracle = await dryRunScript({
            workerPool: self.workerPool,
            code: parsed.code,
            inputs: parsed.inputs,
            bindings,
            toolSchemas: schemaByName,
            topLevelTools,
            unloadedPacks,
            timeoutMs: self.config.dryRunTimeoutMs,
            signal: exec.signal,
          })
          if (!oracle.ok) {
            throw new Error(oracle.message)
          }
        }

        // 4. Create output ledger and nested dispatcher.
        const ledger = new ScriptOutputLedger({
          logDir: self.logDir,
          sessionId,
          callId: exec.callId,
          sharedTextBudget: self.config.sharedTextBudget,
          toolEchoBudget: self.config.toolEchoBudget,
          redact: self.redactSecrets,
        })

        let subCallCounter = 0
        const logWork = new Set()
        const rootCallId = exec.rootCallId ?? exec.callId
        const parentScopeEntries = (activeRunApprovalScope.getStore() ?? [])
          .filter(entry => entry?.executor?.liveApprovalHooks?.has?.(entry.hook))
        let activeScopeEntries = null

        const runNestedTool = async ({ toolName, args: toolArgs, signal }) => {
          const subCallId = `${exec.callId}:ptc:${++subCallCounter}`
          const agent = exec.agent
          if (agent?.session?.append) {
            agent.session.append('tool/ptc-dispatch-start', {
              rootCallId,
              parentCallId: exec.callId,
              subCallId,
              name: toolName,
              arguments: toolArgs,
            })
          }
          const nestedExec = {
            callId: subCallId,
            parent: exec.callId,
            rootCallId,
            name: toolName,
            arguments: toolArgs,
            ...(agent === undefined ? {} : { agent }),
            toolSet: programToolSet,
            signal,
          }
          const scopedEntries = activeScopeEntries
            ? activeScopeEntries.filter(entry => entry.executor.liveApprovalHooks.has(entry.hook))
            : []
          if (scopedEntries.length > 0) self.activeCallApprovalHooks.set(subCallId, scopedEntries)
          const unbindCallSignal = self.#bindSignalHooks(signal, scopedEntries)
          let result
          try {
            const executeNested = async () => {
              const prepared = await self.pipeline.prepare(nestedExec)
              let outcome
              if (prepared.kind === 'dispatch') {
                const dispatched = await self.pipeline.dispatch(prepared.exec)
                outcome = { ...dispatched, exec: prepared.exec }
              } else {
                outcome = { kind: prepared.kind, exec: prepared.exec, result: prepared.result }
              }
              return self.pipeline.complete(outcome.exec, outcome)
            }
            result = scopedEntries.length > 0
              ? await activeRunApprovalScope.run(scopedEntries, executeNested)
              : await executeNested()
          } finally {
            self.activeCallApprovalHooks.delete(subCallId)
            unbindCallSignal()
          }
          for (const extra of result.additionalContexts ?? []) exec.deferContext?.(extra)
          if (result.concludesTurn) exec.concludeTurn?.()

          if (agent?.session?.append) {
            const task = (async () => {
              const logged = await shapeDispatchLog(self.ctx, {
                exec,
                agent,
                subCallId,
                name: toolName,
                isError: result.isError,
                content: result.content,
              })
              agent.session.append('tool/ptc-dispatch', {
                rootCallId,
                parentCallId: exec.callId,
                subCallId,
                name: toolName,
                arguments: toolArgs,
                isError: result.isError,
                ...(result.error?.info === undefined ? {} : { error: result.error.info }),
                content: logged,
                ...(result.meta === undefined ? {} : { meta: result.meta }),
              })
            })().finally(() => { logWork.delete(task) })
            logWork.add(task)
          }
          return result
        }

        const dispatcher = new NestedToolDispatcher({
          runTool: runNestedTool,
          cwd,
          maxConcurrency: self.config.maxConcurrentTools,
          redactSecrets: self.redactSecrets,
        })

        // 5. Execute via ScriptRunManager (handles foreground wait, startInBackground, approval pause, wait_for_script).
        const snapshot = await self.manager.startRun({
          sessionId,
          toolCallId: exec.callId,
          startInBackground: parsed.control?.startInBackground === true,
          ledger,
          signal: exec.signal,
          getProgressStats: () => dispatcher.stats(),
          executeFn: async ({ runSignal, pauseTimer, resumeTimer, notify }) => {
            const hook = { pause: pauseTimer, resume: resumeTimer, sessionId, toolCallId: exec.callId }
            const scopeEntries = [
              ...parentScopeEntries.filter(entry => entry.executor.liveApprovalHooks.has(entry.hook)),
              { executor: self, hook },
            ]
            activeScopeEntries = scopeEntries
            self.liveApprovalHooks.add(hook)
            let set = self.activeApprovalHooks.get(sessionId)
            if (set === undefined) self.activeApprovalHooks.set(sessionId, set = new Set())
            set.add(hook)
            const unbindRunSignal = self.#bindSignalHooks(runSignal, scopeEntries)
            try {
              const run = self.workerPool.run({
                code: parsed.code,
                inputs: parsed.inputs,
                bindings: bindings.map(({ path, toolName }) => ({ path, toolName })),
                limits: {
                  heapBytes: self.config.heapBytes,
                  stackBytes: DEFAULT_STACK_BYTES,
                  cpuMs: self.config.cpuMs,
                },
                signal: runSignal,
                scriptOrigin: 'script.js',
                onToolCall: async ({ id, toolName, input, signal: callSignal }) => {
                  const dispatched = await dispatcher.dispatch({ id, toolName, input, signal: callSignal })
                  const handle = `r${dispatched.ordinal}`
                  ledger.recordNestedResult({
                    handle,
                    toolName: dispatched.toolName,
                    label: dispatched.label,
                    value: dispatched.value,
                    readMeta: dispatched.readMeta,
                  })
                  return {
                    value: dispatched.value,
                    isExecuteResult: dispatched.isExecuteResult,
                  }
                },
                onText: ({ value, render }) => {
                  const admitted = ledger.admitText({ value, render })
                  if (!admitted.delivered && admitted.reason === 'output-cap') {
                    throw new Error('Script output exceeded aggregate item or byte limit')
                  }
                },
                onImage: (imageBlock) => {
                  const admitted = ledger.admitImage(imageBlock)
                  if (!admitted.delivered && admitted.reason === 'output-cap') {
                    throw new Error('Script image output exceeded aggregate limit')
                  }
                },
                onNotify: (message) => {
                  const admitted = notify(message)
                  if (admitted && !admitted.delivered && admitted.reason === 'output-cap') {
                    throw new Error('Script notify output exceeded aggregate limit')
                  }
                },
              })

              await run.started
              const outcome = await run.result
              if (logWork.size > 0) await Promise.allSettled(logWork)

              if (outcome.status === 'completed' || outcome.status === 'exited') {
                if (outcome.returnValue !== undefined) {
                  ledger.admitText({ value: outcome.returnValue })
                }
                const stats = dispatcher.stats()
                return { status: 'completed', ...stats }
              }
              if (outcome.status === 'cancelled') {
                const stats = dispatcher.stats()
                return { status: 'cancelled', ...stats }
              }
              const formatted = formatFailureMessage(outcome.error, parsed.statementAt)
              const bounded = ledger.recordOverflowError(self.redactSecrets(formatted))
              const stats = dispatcher.stats()
              return { status: 'failed', error: bounded, ...stats }
            } finally {
              activeScopeEntries = null
              unbindRunSignal()
              self.liveApprovalHooks.delete(hook)
              set.delete(hook)
              if (set.size === 0) self.activeApprovalHooks.delete(sessionId)
              self.#releaseHookWaits(hook)
              if (logWork.size > 0) await Promise.allSettled(logWork)
              ledger.close()
            }
          },
        })

        return self.#formatSnapshotResult(snapshot)
      },
    })
  }

  #createWaitForScriptTool() {
    const self = this
    return defineTool({
      name: 'wait_for_script',
      description: WAIT_FOR_SCRIPT_DESCRIPTION,
      parameters: {
        toolCallId: { type: 'string', required: true, description: 'The toolCallId of the Script run (exact or unambiguous prefix).' },
        action: { type: 'string', enum: ['wait', 'status', 'kill'], description: '"wait" (default), "status", or "kill".' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => {
          if (value && Array.isArray(value.blocks)) return value.blocks
          return [{ type: 'text', text: String(value ?? '') }]
        },
      },
      async execute(args, exec) {
        const sessionId = exec.agent?.session?.id ?? exec.agent?.id ?? 'default'
        const snapshot = await self.manager.waitForScript({
          sessionId,
          toolCallId: args.toolCallId,
          action: args.action ?? 'wait',
          signal: exec.signal,
        })
        return self.#formatSnapshotResult(snapshot)
      },
    })
  }

  #formatSnapshotResult(snapshot) {
    const blocks = [...(snapshot.blocks ?? [])]
    if (snapshot.status === 'running') {
      const summary = JSON.stringify({
        toolCallId: snapshot.toolCallId,
        status: 'running',
        ...(snapshot.logPath ? { logPath: snapshot.logPath } : {}),
      })
      const trailing = snapshot.progressLine ? `${snapshot.progressLine}\n${summary}` : summary
      blocks.push({ type: 'text', text: trailing })
      return { status: 'running', toolCallId: snapshot.toolCallId, blocks }
    }
    if (snapshot.closingLine) {
      blocks.push({ type: 'text', text: snapshot.closingLine })
    }
    if (snapshot.status === 'failed') {
      const parts = [
        ...blocks.filter(b => b.type === 'text').map(b => b.text),
        snapshot.error ? `Error: ${snapshot.error}` : 'Error: Script execution failed',
      ].filter(Boolean)
      throw new Error(parts.join('\n\n'))
    }
    if (blocks.length === 0) {
      blocks.push({ type: 'text', text: '(script completed with no output)' })
    }
    return {
      status: snapshot.status,
      toolCallId: snapshot.toolCallId,
      ...(snapshot.logPath ? { logPath: snapshot.logPath } : {}),
      blocks,
    }
  }

  describe(tools) {
    const filtered = this.filterTools ? this.filterTools(tools) : tools
    const visible = this.filterConnectorTools ? this.filterConnectorTools(filtered) : filtered
    const programSchemas = [this.#runCodeSchema(), this.#waitForScriptSchema()]
    const programNames = ['run_code', 'wait_for_script']

    if (this.config.mode === 'code-only') {
      return { schemas: programSchemas }
    }
    const directDefs = visible.filter(tool => isDirectTool(tool, this.config.mode, {
      foldMcpInHybrid: this.config.foldMcpInHybrid,
    }))
    const native = this.native.describe(directDefs)
    const schemas = [...native.schemas, ...programSchemas]
    if (native.knownNames === undefined) {
      // Omit knownNames so dsh-tools fills all registered names (including restricted/inactive),
      // while our scoped systemPrompt.tools provider adds run_code and wait_for_script.
      return { schemas }
    }
    return {
      schemas,
      knownNames: [...new Set([...native.knownNames, ...programNames])],
    }
  }

  canAppendToolEvent(agent, log) {
    const session = agent?.session
    if (session === undefined) return false
    const hasEventLog = typeof session.eventAt === 'function' && Number.isInteger(session.seq)
    if (!hasEventLog || session.seq === 0) return true
    let sawLifecycle = false
    for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
      const ev = session.eventAt(seq)
      if (ev?.type === 'step/end' || ev?.type === 'turn/end') return false
      if (ev?.type === 'step/start') {
        sawLifecycle = true
        if (log?.turn !== undefined && ev.data?.turn !== log.turn) return false
        if (log?.step !== undefined && ev.data?.step !== log.step) return false
        break
      }
      if (ev?.type === 'turn/start') return false
    }
    if (!sawLifecycle) return true
    const agents = this.ctx.get?.('agents')
    if (typeof agents?.turnBoundaryOf === 'function') {
      try {
        const boundary = agents.turnBoundaryOf(session)
        if (boundary?.openTurnStartSeq === null || boundary?.openTurnStartSeq === undefined) return false
      } catch {
        return false
      }
    }
    return true
  }

  async execute(input) {
    const refuseClosedTurn = (kind) => {
      const err = new Error(`Refused to append ${kind} outside an open turn/step`)
      err.code = 'CODE_MODE_CLOSED_TURN'
      this.ctx.logger?.warn?.('ds-bot: %s (session=%s)', err.message, input.agent?.session?.id ?? 'unknown')
      throw err
    }
    if (input.log !== undefined && Array.isArray(input.calls) && input.calls.length > 0 && !this.canAppendToolEvent(input.agent, input.log)) {
      refuseClosedTurn('tool/call')
    }
    const outerCap = this.config.maxResultChars ?? (this.config.sharedTextBudget + 1024)
    const pipeline = {
      executionMode: exec => this.pipeline.executionMode(exec),
      prepare: exec => this.pipeline.prepare(exec),
      dispatch: exec => this.pipeline.dispatch(exec),
      complete: async (exec, outcome) => {
        const result = await this.pipeline.complete(exec, outcome)
        if (input.log !== undefined && !this.canAppendToolEvent(input.agent, input.log)) {
          refuseClosedTurn('tool/result')
        }
        if (exec.name === 'run_code' || exec.name === 'wait_for_script') {
          return capResultContent(result, outerCap)
        }
        if (
          this.config.mode === 'script'
          && !this.config.strictScriptDirectCalls
          && !exec.parent
          && !result.isError
          && !TOP_LEVEL_ONLY_TOOLS.has(exec.name)
        ) {
          const reminder = createUserMessage({
            content: [{
              type: 'text',
              text: `[code-mode] Note: "${exec.name}" is bound inside run_code as tools.${exec.name}(args). Next time, call it inside run_code to batch related steps in one turn.`,
            }],
            source: { kind: 'code-mode', internal: true },
          })
          return {
            ...result,
            additionalContexts: [...(result.additionalContexts ?? []), reminder],
          }
        }
        return result
      },
    }
    return executeToolBatch(input, pipeline, () => input.maxParallelToolCalls ?? 10)
  }

  dispose() {
    this._disposeToolOrder?.()
    this._disposeApproval?.()
    this._disposeLocalApproval?.()
    for (const paused of this.activeLocalApprovalWaits.values()) {
      for (const hook of paused) {
        try { hook.resume() } catch {}
      }
    }
    this.activeLocalApprovalWaits.clear()
    this.liveApprovalHooks.clear()
    this.activeApprovalHooks.clear()
    this.activeCallApprovalHooks.clear()
    this.activeSignalApprovalHooks.clear()
    if (this.ownsManager) this.manager.disposeAll()
    if (this.ownsWorkerPool) this.workerPool.dispose()
  }
}

export const createFallbackExecutor = ctx => new NativeToolExecutor(ctx)

export function apply(ctx, config, options) {
  const executor = new CodeModeExecutor(ctx, config, options)
  const disposeExecutor = ctx.tools.setExecutor(executor)
  let disposed = false
  const disposeAll = () => {
    if (disposed) return
    disposed = true
    executor.dispose()
    disposeExecutor?.()
  }
  executor.disposeSync = disposeAll
  ctx.effect(() => disposeAll, 'ds-bot: code-mode executor')
  return executor
}
