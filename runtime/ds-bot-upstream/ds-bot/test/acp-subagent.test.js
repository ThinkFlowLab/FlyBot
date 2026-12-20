import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AcpEngine, describeCall } from '../src/host/local-agents/acp.js'
import { claudeActivity } from '../src/host/local-agents/claude.js'
import { install as installTurns } from '../src/host/turns.js'

function makeSession() {
  const engine = new AcpEngine({ id: 'antigravity', name: 'Antigravity', kind: 'acp', command: 'agy', args: ['acp'] })
  const events = []
  const session = engine.sessionFor('dsh-s1')
  session.acpSessionId = 'acp-s1'
  session.running = true
  session.push = event => events.push(event)
  session.promptTurn = {
    cancelled: false,
    controller: new AbortController(),
    steps: 0,
    lastUsed: undefined,
    sawStepWork: false,
    openToolCalls: new Set(),
    closedToolCalls: new Set(),
    asyncSubagents: new Map(),
  }
  return { engine, session, events }
}

test('describeCall extracts role, type, and summary for local-CLI subagent calls without hijacking generic, non-spawn, or team calls', () => {
  assert.equal(
    describeCall({
      name: 'invoke_subagent',
      kind: 'other',
      title: 'Run invoke_subagent',
      rawInput: { Model: 'flash_lite', Role: 'Probe Reader', TypeName: 'research', Prompt: 'Read /tmp/hello.txt\nand return it.' },
    }),
    'Subagent (Probe Reader · research): Read /tmp/hello.txt and return it.',
  )
  assert.equal(
    describeCall({
      name: 'swarm',
      kind: 'other',
      title: 'Run swarm',
      rawInput: { action: 'add', name: 'auditor', brief: 'Review parser edge cases' },
    }),
    'Subagent (auditor): Review parser edge cases',
  )
  // Read-only swarm inspection stays a normal tool call, not a subagent spawn.
  assert.equal(
    describeCall({
      name: 'swarm',
      kind: 'other',
      title: 'Run swarm',
      rawInput: { action: 'status' },
    }),
    'Run swarm',
  )
  // Generic "task" / "agent" tools require subagent input fields so unrelated task tools are untouched.
  assert.equal(
    describeCall({
      name: 'task',
      kind: 'edit',
      title: 'Update task #42',
      rawInput: { id: 42, status: 'done' },
    }),
    'Update task #42',
  )
  assert.equal(
    describeCall({
      name: 'Task',
      kind: 'other',
      title: 'Task',
      rawInput: { subagent_type: 'Explore', description: 'Inspect auth handlers' },
    }),
    'Subagent (Explore): Inspect auth handlers',
  )
  assert.equal(
    describeCall({
      name: 'run_workflow',
      kind: 'other',
      title: 'Run run_workflow',
      rawInput: { Description: 'Audit client modules' },
    }),
    'Subagent workflow: Audit client modules',
  )
  // Team MCP tools are never rewritten as local subagents (even when identified via _meta).
  assert.equal(
    describeCall({
      name: 'mcp__dsbot__delegate_work',
      title: 'delegate_work',
      rawInput: { to: 'Codex', goal: 'Review PR' },
    }),
    'delegate_work',
  )
  assert.equal(
    describeCall({
      _meta: { 'cognition.ai/toolName': 'mcp__dsbot__task_start' },
      title: 'task_start',
      rawInput: { title: 'Background check' },
    }),
    'task_start',
  )
})

test('ACP async subagent launches emit waiting status only for subagent completion, keep toolRunning active, and do not leak waiting onto later tools', () => {
  const { engine, session, events } = makeSession()

  // Recorded Antigravity invoke_subagent sequence: in_progress -> completed in <1s while subagent runs in background.
  engine.onNotice('session/update', {
    sessionId: 'acp-s1',
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_1',
      name: 'invoke_subagent',
      kind: 'other',
      title: 'Run invoke_subagent',
      status: 'in_progress',
      rawInput: { Model: 'flash_lite', Role: 'Probe Reader', TypeName: 'research', Prompt: 'Read hello.txt' },
    },
  })
  assert.equal(engine.toolRunning(session), true)
  assert.deepEqual(events.at(-1), { type: 'activity', text: '▸ Subagent (Probe Reader · research): Read hello.txt' })

  engine.onNotice('session/update', {
    sessionId: 'acp-s1',
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_1',
      name: 'invoke_subagent',
      kind: 'other',
      title: 'Run invoke_subagent',
      status: 'completed',
      rawInput: { Model: 'flash_lite', Role: 'Probe Reader', TypeName: 'research', Prompt: 'Read hello.txt' },
    },
  })
  // Even after openToolCalls empties, toolRunning stays true so ACTIVE_TOOL_CLOSE_MS protects the wait.
  assert.equal(session.promptTurn.openToolCalls.size, 0)
  assert.equal(engine.toolRunning(session), true)
  assert.deepEqual(events.at(-1), { type: 'status', text: 'Waiting on subagent · Probe Reader', waiting: true })

  // Launching a second async subagent switches waiting status to plural count.
  engine.onNotice('session/update', {
    sessionId: 'acp-s1',
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_2',
      name: 'invoke_subagent',
      status: 'completed',
      rawInput: { Role: 'Code Auditor', TypeName: 'research', Prompt: 'Check tests' },
    },
  })
  assert.equal(engine.toolRunning(session), true)
  assert.deepEqual(events.at(-1), { type: 'status', text: 'Waiting on 2 subagents', waiting: true })

  // Later unrelated tool calls return to normal idle when they finish (never re-emitting stale waiting status).
  engine.onNotice('session/update', {
    sessionId: 'acp-s1',
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_bash',
      name: 'run_command',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { CommandLine: 'npm test' },
    },
  })
  engine.onNotice('session/update', {
    sessionId: 'acp-s1',
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_bash',
      status: 'completed',
    },
  })
  assert.deepEqual(events.at(-1), { type: 'idle' })

  // Killing all subagents (either kill_all or killAll) clears asyncSubagents and drops toolRunning.
  engine.onNotice('session/update', {
    sessionId: 'acp-s1',
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_3',
      name: 'manage_subagents',
      status: 'in_progress',
      rawInput: { Action: 'killAll' },
    },
  })
  engine.onNotice('session/update', {
    sessionId: 'acp-s1',
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_3',
      name: 'manage_subagents',
      status: 'completed',
      rawInput: { Action: 'killAll' },
    },
  })
  assert.equal(engine.toolRunning(session), false)
  assert.deepEqual(events.at(-1), { type: 'idle' })
})

test('failed launches, anonymous missing-id launches, and cancelled turns keep asyncSubagents and toolRunning sound', () => {
  const { engine, session, events } = makeSession()

  engine.onNotice('session/update', {
    sessionId: 'acp-s1',
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_fail',
      name: 'invoke_subagent',
      status: 'in_progress',
      rawInput: { Role: 'Broken Runner', TypeName: 'research', Prompt: 'Oops' },
    },
  })
  engine.onNotice('session/update', {
    sessionId: 'acp-s1',
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_fail',
      name: 'invoke_subagent',
      status: 'failed',
      rawInput: { Role: 'Broken Runner', TypeName: 'research', Prompt: 'Oops' },
    },
  })
  assert.equal(engine.toolRunning(session), false)
  assert.equal(events.some(event => event.type === 'status' && event.waiting === true), false)
  assert.deepEqual(events.at(-1), { type: 'idle' })

  // Missing-toolCallId launches are skipped from asyncSubagents tracking so multi-frame
  // in_progress/completed/failed updates never double-count or leave undeletable entries.
  engine.onNotice('session/update', {
    sessionId: 'acp-s1',
    update: {
      sessionUpdate: 'tool_call',
      name: 'invoke_subagent',
      status: 'in_progress',
      rawInput: { Role: 'Anon', TypeName: 'research', Prompt: 'A' },
    },
  })
  engine.onNotice('session/update', {
    sessionId: 'acp-s1',
    update: {
      sessionUpdate: 'tool_call_update',
      name: 'invoke_subagent',
      status: 'completed',
      rawInput: { Role: 'Anon', TypeName: 'research', Prompt: 'A' },
    },
  })
  assert.equal(session.promptTurn.asyncSubagents.size, 0)
  assert.equal(engine.toolRunning(session), false)

  // Empty rawInput on a follow-up completed update preserves the Role label captured earlier.
  engine.onNotice('session/update', {
    sessionId: 'acp-s1',
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_keep_role',
      name: 'invoke_subagent',
      status: 'in_progress',
      rawInput: { Role: 'Code Reviewer', TypeName: 'research', Prompt: 'Inspect diff' },
    },
  })
  engine.onNotice('session/update', {
    sessionId: 'acp-s1',
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_keep_role',
      name: 'invoke_subagent',
      status: 'completed',
      rawInput: {},
    },
  })
  assert.equal(session.promptTurn.asyncSubagents.get('call_keep_role'), 'Code Reviewer')
  assert.deepEqual(events.at(-1), { type: 'status', text: 'Waiting on subagent · Code Reviewer', waiting: true })

  // Cancelling the prompt immediately drops toolRunning.
  session.promptTurn.cancelled = true
  assert.equal(engine.toolRunning(session), false)
})

test('turns.js keeps waiting localDoing across thought chunks and clears it on idle or a subsequent tool activity', () => {
  const rt = {
    ctx: { on() {} },
    state: { bots: [{ id: 'b1', sessionId: 's1', name: 'Agy' }], rooms: [], exchangeTurns: {} },
    groupOwners: new Map(),
    selfOf: () => 'b1',
    botBySession: () => ({ id: 'b1', sessionId: 's1', name: 'Agy' }),
    roomBySession: () => undefined,
  }
  installTurns(rt)
  rt.live.set('s1', { turn: 1, calls: new Map(), info: undefined })

  // Waiting status persists across intermediate thought chunks.
  rt.noteLocalAgentEvent('s1', { type: 'status', text: 'Waiting on subagent · Probe Reader', waiting: true })
  assert.equal(rt.live.get('s1').localDoing?.note, 'Waiting on subagent · Probe Reader')
  assert.equal(rt.live.get('s1').localDoing?.waiting, true)
  rt.noteLocalAgentEvent('s1', { type: 'thought', text: 'Waiting for the subagent to reply...' })
  assert.equal(rt.live.get('s1').localDoing?.note, 'Waiting on subagent · Probe Reader')

  // A subsequent normal activity overwrites waiting, and thought clears non-waiting activity as before.
  rt.noteLocalAgentEvent('s1', { type: 'activity', text: '▸ Run `npm test`' })
  assert.equal(rt.live.get('s1').localDoing?.waiting, undefined)
  rt.noteLocalAgentEvent('s1', { type: 'thought', text: 'Checking output' })
  assert.equal(rt.live.get('s1').localDoing, undefined)

  // Explicit idle clears waiting localDoing too.
  rt.noteLocalAgentEvent('s1', { type: 'status', text: 'Waiting on subagent · Probe Reader', waiting: true })
  rt.noteLocalAgentEvent('s1', { type: 'idle' })
  assert.equal(rt.live.get('s1').localDoing, undefined)
})

test('claudeActivity formats Agent and Task tool_use blocks as Subagent activities', () => {
  assert.equal(
    claudeActivity({ name: 'Agent', input: { subagent_type: 'Explore', description: 'Find ACP handlers' } }),
    'Subagent (Explore): Find ACP handlers',
  )
  assert.equal(
    claudeActivity({ name: 'Task', input: { prompt: 'Summarize diff\nwith context' } }),
    'Subagent: Summarize diff with context',
  )
  assert.equal(
    claudeActivity({ name: 'Read', input: { file_path: 'src/host/acp.js' } }),
    'Read src/host/acp.js',
  )
})
