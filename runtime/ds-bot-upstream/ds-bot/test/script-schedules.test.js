import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createRuntime } from '../index.js'
import { computeNextOccurrence, interpretCheckResult, normalizeWhen, SCRIPT_SCHEDULES_FILE } from '../src/host/script-schedules.js'
import { fakeContext } from './fake-ctx.js'

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 },
    w1: { id: 'w1', sessionId: 'w1', name: 'Writer', role: 'Writer', instructions: '', createdAt: 2 },
  },
  rooms: {
    g1: {
      id: 'g1',
      name: 'Launch',
      named: true,
      members: ['m1', 'w1'],
      admin: 'm1',
      mode: 'admin',
      notice: '',
      sessions: { m1: 'g1-m1', w1: 'g1-w1' },
      createdAt: 4,
    },
  },
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

async function createRealPtcRuntime(t) {
  const [
    { PtcRuntime },
    { mountAgentLoopTestDependencies },
    { default: FsLocal },
    { default: SubprocessLocal },
    { default: SandboxLocal },
    { default: SandboxPolicy },
    { default: NodePtcRuntime },
  ] = await Promise.all([
    import('@deepseek-ai/dsh-ptc-runtime'),
    import('@deepseek-ai/dsh-agent-loop-testkit'),
    import('@deepseek-ai/dsh-fs-local'),
    import('@deepseek-ai/dsh-subprocess-local'),
    import('@deepseek-ai/dsh-sandbox-local'),
    import('@deepseek-ai/dsh-sandbox-policy'),
    import('@deepseek-ai/dsh-ptc-runtime-node'),
  ])
  const host = new Context()
  await mountAgentLoopTestDependencies(host)
  await host.plugin(FsLocal)
  await host.plugin(SubprocessLocal)
  await host.plugin(SandboxLocal)
  await host.plugin(SandboxPolicy, { defaultMode: 'workspace-write' })
  await host.plugin(NodePtcRuntime, { executionMode: 'per-call', timeoutMs: 30000 })
  const runtime = host.get('ptcRuntime')
  assert.ok(runtime instanceof PtcRuntime, 'expected real @deepseek-ai/dsh-ptc-runtime-node instance')
  t.after(async () => { await host.fiber.dispose() })
  return runtime
}

function makeFakeAgent(id, sentMessages) {
  return {
    id,
    session: { id, header: { delegationDepth: 0 } },
    options: { subagentDepth: 0 },
    followup(message) {
      sentMessages.push({ sessionId: id, message })
    },
  }
}

function setupHost(t, { ptcRuntime, tools = [], approvalDecision = 'allowed-once', team = TEAM, readOnly = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-script-sched-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const sentMessages = []
  const agentsMap = new Map([
    ['m1', makeFakeAgent('m1', sentMessages)],
    ['w1', makeFakeAgent('w1', sentMessages)],
    ['g1', makeFakeAgent('g1', sentMessages)],
    ['g1-m1', makeFakeAgent('g1-m1', sentMessages)],
    ['g1-w1', makeFakeAgent('g1-w1', sentMessages)],
  ])
  const approvalRequests = []
  const services = {
    agents: {
      get: id => agentsMap.get(id),
      list: () => [...agentsMap.values()],
    },
    ...(ptcRuntime ? { ptcRuntime } : {}),
    ...(approvalDecision === null ? {} : {
      approval: {
        async request(req) {
          approvalRequests.push(req)
          return typeof approvalDecision === 'function' ? approvalDecision(req) : approvalDecision
        },
      },
    }),
  }
  const ctx = fakeContext({ services })
  ctx.tools.definitions = () => tools
  ctx.waterfall = async (...args) => {
    const hasCarrier = typeof args[0] !== 'string'
    const event = hasCarrier ? args[1] : args[0]
    const payload = hasCarrier ? args[2] : args[1]
    const terminal = hasCarrier ? args[3] : args[2]
    const list = ctx.listeners.get(event) ?? []
    let idx = 0
    const next = async () => {
      if (idx >= list.length) return terminal()
      const fn = list[idx++]
      return fn(payload, next)
    }
    return next()
  }
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (route) => { ctx.route = route; return register(route) }
  const rt = createRuntime(ctx, { home, memoryReview: false })
  if (readOnly) {
    rt.readOnly = () => 'Read-only test window'
  }
  rt.resolveAgent = async id => agentsMap.get(id)
  rt.withSessionLease = async (_id, fn) => fn()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const call = async (endpoint, payload = {}) => (
    await ctx.route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
  ).json()
  return { ctx, home, rt, call, sentMessages, approvalRequests, agentsMap }
}

test('computeNextOccurrence and normalizeWhen handle every, daily, weekly, and at across time zones', () => {
  const base = Date.parse('2026-12-09T10:00:00.000Z')
  assert.equal(
    computeNextOccurrence(normalizeWhen({ kind: 'every', minutes: 5 }, base), base),
    '2026-12-09T10:05:00.000Z',
  )
  // 2026-12-09T10:00Z is 18:00 Asia/Shanghai; daily 09:00 Asia/Shanghai next fires 2026-12-10T01:00:00Z.
  assert.equal(
    computeNextOccurrence(normalizeWhen({ kind: 'daily', time: '09:00', timeZone: 'Asia/Shanghai' }, base), base),
    '2026-12-10T01:00:00.000Z',
  )
  // 2026-12-09 is Wednesday (3); weekly Friday (5) at 09:00 UTC fires 2026-12-11T09:00:00Z.
  assert.equal(
    computeNextOccurrence(normalizeWhen({ kind: 'weekly', time: '09:00', timeZone: 'UTC', weekdays: [5] }, base), base),
    '2026-12-11T09:00:00.000Z',
  )
  assert.equal(
    computeNextOccurrence(normalizeWhen({ kind: 'at', at: '2026-12-10T00:00:00.000Z' }, base), base),
    '2026-12-10T00:00:00.000Z',
  )
  assert.throws(() => normalizeWhen({ kind: 'at', at: '2020-01-01T00:00:00.000Z' }, base), /future/)
  assert.throws(() => normalizeWhen({ kind: 'every', minutes: 0 }, base), /1 minute/)
  assert.throws(() => normalizeWhen({ kind: 'daily', time: '09:00', timeZone: 'Mars/Olympus' }, base), /time zone/)
})

test('interpretCheckResult maps empty/false to 0-token noop and strings/objects to wake prompts', () => {
  assert.deepEqual(interpretCheckResult(null), { outcome: 'noop', prompt: null, summary: null })
  assert.deepEqual(interpretCheckResult(undefined), { outcome: 'noop', prompt: null, summary: null })
  assert.deepEqual(interpretCheckResult(false), { outcome: 'noop', prompt: null, summary: null })
  assert.deepEqual(interpretCheckResult('   '), { outcome: 'noop', prompt: null, summary: null })
  assert.deepEqual(interpretCheckResult({ wake: false, summary: 'All 4 checks green' }), {
    outcome: 'noop',
    prompt: null,
    summary: 'All 4 checks green',
  })
  assert.deepEqual(interpretCheckResult('CI failed on linux-x64\nCheck logs'), {
    outcome: 'triggered',
    prompt: 'CI failed on linux-x64\nCheck logs',
    summary: 'CI failed on linux-x64',
  })
  assert.deepEqual(interpretCheckResult(true, 'Investigate alert', 'Alert'), {
    outcome: 'triggered',
    prompt: 'Investigate alert',
    summary: 'Investigate alert',
  })
  assert.deepEqual(interpretCheckResult({ prompt: 'New PR comment #42', summary: 'PR #42 updated' }), {
    outcome: 'triggered',
    prompt: 'New PR comment #42',
    summary: 'PR #42 updated',
  })
})

test('real @deepseek-ai/dsh-ptc-runtime-node: 0-token noop, stateful cursor dedup, and [SCHEDULE REMINDER] wake', async (t) => {
  const ptcRuntime = await createRealPtcRuntime(t)
  let ciState = { runId: 'run-100', status: 'success', log: '' }
  const fakeTools = [
    {
      name: 'mcp__github__latest_ci',
      description: 'Fetch latest CI status',
      parameters: {},
      async execute() {
        return ciState
      },
    },
  ]
  const { home, call, sentMessages } = setupHost(t, { ptcRuntime, tools: fakeTools })

  const script = `
    const ci = await tools.mcp__github__latest_ci({});
    if (ci.status === 'success') {
      return { wake: false, summary: 'CI green (' + ci.runId + ')' };
    }
    const seen = await state.get('lastAlertedRun');
    if (seen === ci.runId) {
      return { wake: false, summary: 'Already alerted ' + ci.runId };
    }
    await state.set({ key: 'lastAlertedRun', value: ci.runId });
    return 'CI failed on ' + ci.runId + ': ' + ci.log;
  `

  // 1. Draft dry-run test before saving: 0-token noop, nothing saved or delivered.
  const draftTest = await call('schedule-test', { target: 'm1', title: 'CI Watch', script })
  assert.equal(draftTest.ok, true, JSON.stringify(draftTest))
  assert.equal(draftTest.value.result.outcome, 'noop')
  assert.equal(draftTest.value.result.summary, 'CI green (run-100)')
  assert.equal(sentMessages.length, 0)

  // 2. Create script schedule.
  const created = await call('schedule-create', {
    mode: 'script',
    target: 'm1',
    title: 'CI Watch',
    script,
    when: { kind: 'every', minutes: 5 },
  })
  assert.equal(created.ok, true, JSON.stringify(created))
  assert.equal(created.value.scriptAvailable, true)
  assert.equal(created.value.tasks.length, 1)
  const taskId = created.value.tasks[0].id
  assert.match(taskId, /^sc_/)

  // 3. Tick while CI is green: 0 tokens, no message sent, checkCount = 1, triggerCount = 0.
  const run1 = await call('schedule-run', { id: taskId, dryRun: false })
  assert.equal(run1.ok, true)
  assert.equal(run1.value.result.outcome, 'noop')
  assert.equal(sentMessages.length, 0)
  assert.equal(run1.value.view.tasks[0].checkCount, 1)
  assert.equal(run1.value.view.tasks[0].triggerCount, 0)
  assert.equal(run1.value.view.tasks[0].lastSummary, 'CI green (run-100)')

  // 4. CI fails: wakes Bot with standard [SCHEDULE REMINDER] framing and persists cursor state.
  ciState = { runId: 'run-101', status: 'failure', log: 'unit test timeout' }
  const run2 = await call('schedule-run', { id: taskId, dryRun: false })
  assert.equal(run2.ok, true)
  assert.equal(run2.value.result.outcome, 'triggered')
  assert.equal(sentMessages.length, 1)
  assert.equal(sentMessages[0].sessionId, 'm1')
  assert.equal(sentMessages[0].message.source.kind, 'schedule')
  const wakeText = sentMessages[0].message.content[0].text
  assert.match(wakeText, /^\[SCHEDULE REMINDER\]/)
  assert.match(wakeText, /CI failed on run-101: unit test timeout/)
  assert.equal(run2.value.view.tasks[0].checkCount, 2)
  assert.equal(run2.value.view.tasks[0].triggerCount, 1)

  // 5. Next tick with SAME failing runId: state cursor deduplicates -> 0 tokens, no second wake!
  const run3 = await call('schedule-run', { id: taskId, dryRun: false })
  assert.equal(run3.ok, true)
  assert.equal(run3.value.result.outcome, 'noop')
  assert.equal(run3.value.result.summary, 'Already alerted run-101')
  assert.equal(sentMessages.length, 1)
  assert.equal(run3.value.view.tasks[0].checkCount, 3)
  assert.equal(run3.value.view.tasks[0].triggerCount, 1)

  // Verify persisted store file exists and recorded state.
  const persisted = JSON.parse(readFileSync(join(home, SCRIPT_SCHEDULES_FILE), 'utf8'))
  assert.equal(persisted.tasks[0].state.lastAlertedRun, 'run-101')

  // 6. Pause, resume, delete.
  const paused = await call('schedule-pause', { id: taskId, active: false })
  assert.equal(paused.ok, true)
  assert.equal(paused.value.tasks[0].status, 'paused')
  const resumed = await call('schedule-pause', { id: taskId, active: true })
  assert.equal(resumed.ok, true)
  assert.equal(resumed.value.tasks[0].status, 'active')
  const deleted = await call('schedule-delete', { id: taskId })
  assert.equal(deleted.ok, true)
  assert.equal(deleted.value.tasks.length, 0)
})

test('real @deepseek-ai/dsh-ptc-runtime-node: circuit breaker pauses after 3 errors and notifies once', async (t) => {
  const ptcRuntime = await createRealPtcRuntime(t)
  const { call, sentMessages } = setupHost(t, { ptcRuntime })

  const created = await call('schedule-create', {
    mode: 'script',
    target: 'm1',
    title: 'Broken check',
    script: 'throw new Error("upstream 503");',
    when: { kind: 'every', minutes: 5 },
  })
  assert.equal(created.ok, true)
  const taskId = created.value.tasks[0].id

  for (let i = 1; i <= 2; i += 1) {
    const res = await call('schedule-run', { id: taskId, dryRun: false })
    assert.equal(res.value.result.outcome, 'error')
    assert.equal(res.value.view.tasks[0].status, 'active')
    assert.equal(res.value.view.tasks[0].consecutiveErrors, i)
    assert.equal(sentMessages.length, 0)
  }

  const third = await call('schedule-run', { id: taskId, dryRun: false })
  assert.equal(third.value.result.outcome, 'error')
  assert.equal(third.value.view.tasks[0].status, 'paused')
  assert.equal(third.value.view.tasks[0].pausedReason, 'error_limit')
  assert.equal(sentMessages.length, 1)
  assert.match(sentMessages[0].message.content[0].text, /paused after 3 consecutive errors/)
  assert.match(sentMessages[0].message.content[0].text, /upstream 503/)
})

test('security: direct host module imports, privacy.js tools/execute fences, and mutating/shell tools are blocked', async (t) => {
  const ptcRuntime = await createRealPtcRuntime(t)
  const fakeTools = [
    { name: 'write', description: 'write file', parameters: {}, async execute() { return 'mutated' } },
    { name: 'bash', description: 'run shell', parameters: {}, async execute() { return 'shell' } },
    { name: 'save_capability', description: 'save cap', parameters: {}, async execute() { return 'cap' } },
    { name: 'read', description: 'read file', parameters: {}, async execute() { return 'ok' } },
  ]
  const { home, call } = setupHost(t, { ptcRuntime, tools: fakeTools })

  for (const script of [
    'const fs = await import("node:fs"); return fs.readFileSync("/etc/passwd", "utf8");',
    'const m = "node:" + "fs"; const fs = await import(m); return String(fs);',
    'return String(process["getBuiltinModule"]("node:fs"));',
  ]) {
    const bad = await call('schedule-create', {
      mode: 'script',
      target: 'm1',
      title: 'Escape attempt',
      script,
      when: { kind: 'every', minutes: 5 },
    })
    assert.equal(bad.ok, false)
    assert.match(bad.error.message, /cannot import host modules/i)
  }

  // privacy.js hooks tools/execute for run_code and blocks references to host secret/schedule files.
  for (const probe of [
    `const p = ${JSON.stringify(join(home, 'secrets.json'))}; return p;`,
    `const p = ${JSON.stringify(join(home, 'script-schedules.json'))}; return p;`,
  ]) {
    const secretProbe = await call('schedule-test', {
      target: 'm1',
      title: 'Secret file probe',
      script: probe,
    })
    assert.equal(secretProbe.ok, true)
    assert.equal(secretProbe.value.result.outcome, 'error', `expected privacy.js to block: ${probe}`)
  }

  // Runtime lockdown: aliased process, fetch, and Function constructor see undefined (no host read/network escape).
  const runtimeEscape = await call('schedule-test', {
    target: 'm1',
    title: 'Runtime lockdown probe',
    script: `
      const p = process;
      const f = fetch;
      const g = globalThis;
      const fromCtor = (() => {}).constructor("return typeof globalThis.process")();
      return JSON.stringify({ p: typeof p, f: typeof f, g: typeof g, fromCtor });
    `,
  })
  assert.equal(runtimeEscape.ok, true)
  assert.equal(runtimeEscape.value.result.outcome, 'triggered')
  assert.deepEqual(JSON.parse(runtimeEscape.value.result.prompt), {
    p: 'undefined',
    f: 'undefined',
    g: 'undefined',
    fromCtor: 'undefined',
  })

  // Comment- and string-aware scanner does not false-positive on ordinary strings/comments.
  const benign = await call('schedule-test', {
    target: 'm1',
    title: 'Benign text',
    script: '// import (later)\nreturn "Message from \'CI\' — retry eval(x)";',
  })
  assert.equal(benign.ok, true)
  assert.equal(benign.value.result.outcome, 'triggered')
  assert.equal(benign.value.result.prompt, "Message from 'CI' — retry eval(x)")

  const checkTools = await call('schedule-test', {
    target: 'm1',
    title: 'Tool surface check',
    script: 'return JSON.stringify({ hasRead: typeof tools.read, hasWrite: typeof tools.write, hasBash: typeof tools.bash, hasSaveCap: typeof tools.save_capability });',
  })
  assert.equal(checkTools.ok, true)
  assert.equal(checkTools.value.result.outcome, 'triggered')
  assert.deepEqual(JSON.parse(checkTools.value.result.prompt), {
    hasRead: 'function',
    hasWrite: 'undefined',
    hasBash: 'undefined',
    hasSaveCap: 'undefined',
  })
})

test('remote clients cannot create check-script tasks, and pre-execution errors count toward the circuit breaker', async (t) => {
  const ptcRuntime = await createRealPtcRuntime(t)
  const emptyRoomTeam = {
    ...TEAM,
    rooms: {
      g2: {
        id: 'g2',
        name: 'BrandNew',
        named: true,
        members: ['m1'],
        admin: 'm1',
        mode: 'admin',
        notice: '',
        sessions: {},
        createdAt: 5,
      },
    },
  }
  const { rt, call } = setupHost(t, { ptcRuntime, team: emptyRoomTeam })

  await assert.rejects(
    rt.scheduleEndpoint('schedule-create', {
      mode: 'script',
      target: 'm1',
      title: 'Remote script',
      script: 'return null;',
      when: { kind: 'every', minutes: 5 },
    }, { remote: true }),
    /only be created on this computer/i,
  )

  const created = await call('schedule-create', {
    mode: 'script',
    target: 'g2',
    title: 'New group watch',
    script: 'return null;',
    when: { kind: 'every', minutes: 5 },
  })
  assert.equal(created.ok, true)
  const id = created.value.tasks[0].id
  const run = await call('schedule-run', { id, dryRun: false })
  assert.equal(run.ok, true)
  assert.equal(run.value.result.outcome, 'error')
  assert.match(run.value.result.error, /no active member session/i)
  assert.equal(run.value.view.tasks[0].consecutiveErrors, 1)
})

test('schedule_script Bot tool enforces real DSH approval contract, fail-closed without approval, ownership isolation, and group targeting', async (t) => {
  const ptcRuntime = await createRealPtcRuntime(t)
  let decision = 'rejected'
  const { rt, approvalRequests, sentMessages } = setupHost(t, {
    ptcRuntime,
    approvalDecision: () => decision,
  })
  const tool = rt.teamTools.find(def => def.name === 'schedule_script')
  assert.ok(tool, 'schedule_script tool must be registered')

  // Declined approval ('rejected') blocks creation and passes real `agent`.
  await assert.rejects(
    tool.execute({
      action: 'create',
      title: 'Watch PRs',
      script: 'return null;',
      when: { kind: 'every', minutes: 10 },
    }, { agent: { id: 'm1', session: { id: 'm1', header: { delegationDepth: 0 } } } }),
    /declined/i,
  )
  assert.equal(approvalRequests.length, 1)
  assert.equal(approvalRequests[0].agent?.id, 'm1', 'real DSH approval request must pass request.agent')

  // Approved creation ('allowed-once') succeeds for m1.
  decision = 'allowed-once'
  const created = await tool.execute({
    action: 'create',
    title: 'Watch PRs',
    script: 'return "New PR ready";',
    when: { kind: 'every', minutes: 10 },
  }, { agent: { id: 'm1', session: { id: 'm1', header: { delegationDepth: 0 } } } })
  assert.match(created.id, /^sc_/)

  // w1 cannot see, delete, or run m1's script task.
  const w1List = await tool.execute({ action: 'list' }, { agent: { id: 'w1', session: { id: 'w1', header: { delegationDepth: 0 } } } })
  assert.equal(w1List.items.length, 0)
  await assert.rejects(
    tool.execute({ action: 'delete', id: created.id }, { agent: { id: 'w1', session: { id: 'w1', header: { delegationDepth: 0 } } } }),
    /No such task/,
  )

  // m1 can dry-run its own task without waking the chat.
  const dryRun = await tool.execute({ action: 'run', id: created.id, dry_run: true }, { agent: { id: 'm1', session: { id: 'm1', header: { delegationDepth: 0 } } } })
  assert.equal(dryRun.outcome, 'triggered')
  assert.equal(sentMessages.length, 0, 'dry_run must not deliver a wake message')

  // Group member session creates a script targeting the group chat, and non-admin cannot delete admin's group script.
  const groupTask = await tool.execute({
    action: 'create',
    title: 'Group release watch',
    script: 'return "Release tag published";',
    when: { kind: 'every', minutes: 15 },
  }, { agent: { id: 'g1-m1', session: { id: 'g1-m1', header: { delegationDepth: 0 } } } })
  await assert.rejects(
    tool.execute({ action: 'delete', id: groupTask.id }, { agent: { id: 'g1-w1', session: { id: 'g1-w1', header: { delegationDepth: 0 } } } }),
    /No such task/,
  )
  const groupRun = await tool.execute({ action: 'run', id: groupTask.id, dry_run: false }, { agent: { id: 'g1-m1', session: { id: 'g1-m1', header: { delegationDepth: 0 } } } })
  assert.equal(groupRun.outcome, 'triggered')
  assert.equal(sentMessages.length, 1)
  assert.equal(sentMessages[0].sessionId, 'g1', 'group script must wake the group relay session')

  // Without approval service, schedule_script create fails closed.
  const noApproval = setupHost(t, { ptcRuntime, approvalDecision: null })
  const toolNoApproval = noApproval.rt.teamTools.find(def => def.name === 'schedule_script')
  await assert.rejects(
    toolNoApproval.execute({
      action: 'create',
      title: 'No approval',
      script: 'return null;',
      when: { kind: 'every', minutes: 10 },
    }, { agent: { id: 'm1', session: { id: 'm1', header: { delegationDepth: 0 } } } }),
    /approval is unavailable/i,
  )
})

test('delivery failure does not commit dedup state and counts toward circuit breaker', async (t) => {
  const ptcRuntime = await createRealPtcRuntime(t)
  const { home, call, agentsMap } = setupHost(t, { ptcRuntime })
  // Make delivery fail for m1.
  agentsMap.set('m1', {
    id: 'm1',
    session: { id: 'm1', header: { delegationDepth: 0 } },
    options: { subagentDepth: 0 },
    followup() { throw new Error('session offline') },
  })
  const created = await call('schedule-create', {
    mode: 'script',
    target: 'm1',
    title: 'Alert with state',
    script: 'await state.set({ key: "seen", value: "v1" }); return "Wake up";',
    when: { kind: 'every', minutes: 5 },
  })
  const id = created.value.tasks[0].id
  const run = await call('schedule-run', { id, dryRun: false })
  assert.equal(run.value.result.outcome, 'error')
  assert.match(run.value.result.error, /session offline/)
  assert.equal(run.value.view.tasks[0].consecutiveErrors, 1)
  assert.equal(run.value.view.tasks[0].triggerCount, 0)
  const persisted = JSON.parse(readFileSync(join(home, SCRIPT_SCHEDULES_FILE), 'utf8'))
  assert.deepEqual(persisted.tasks[0].state, {}, 'dedup state must NOT be persisted when delivery fails')
})

test('locked vault preserves script task coordinates while redacting text fields', async (t) => {
  const ptcRuntime = await createRealPtcRuntime(t)
  const { rt, call } = setupHost(t, { ptcRuntime })
  const created = await call('schedule-create', {
    mode: 'script',
    target: 'g1',
    title: 'Secret check',
    script: 'return null;',
    when: { kind: 'every', minutes: 5 },
  })
  assert.equal(created.ok, true)
  const id = created.value.tasks[0].id
  rt.groupVaultMask = () => () => '[hidden until vault unlocks]'
  const view = await call('schedules', {})
  assert.equal(view.ok, true)
  const task = view.value.tasks.find(item => item.id === id)
  assert.ok(task, 'task id coordinate must survive vault masking')
  assert.equal(task.mode, 'script')
  assert.equal(task.status, 'active')
  assert.equal(task.roomId, 'g1')
  assert.equal(task.title, '[hidden until vault unlocks]')
  assert.equal(task.script, '[hidden until vault unlocks]')
})

test('read-only host rejects script schedule writes', async (t) => {
  const ptcRuntime = await createRealPtcRuntime(t)
  const { call } = setupHost(t, { ptcRuntime, readOnly: true })
  const res = await call('schedule-create', {
    mode: 'script',
    target: 'm1',
    title: 'Blocked',
    script: 'return null;',
    when: { kind: 'every', minutes: 5 },
  })
  assert.equal(res.ok, false)
  assert.equal(res.error.code, 'bot/read-only')
})
