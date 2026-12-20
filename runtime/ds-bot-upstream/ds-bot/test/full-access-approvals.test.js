import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import PermissionPresetService from '@deepseek-ai/dsh-permission-presets'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import { createScope } from '@deepseek-ai/dsh-scope'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import ApprovalService, { setApprovalPolicy } from '@deepseek-ai/dsh-user-approval'
import { createRuntime } from '../index.js'
import { gateScope } from '../src/host/browser/gate.js'
import { CodeModeExecutor } from '../src/host/code-mode.js'
import { ScriptRunManager } from '../src/host/code-mode/manager.js'
import { adapters } from '../src/host/im/platforms/index.js'
import { fakeAttachments, fakeContext } from './fake-ctx.js'

// Timing knobs for the Code Mode foreground-timer pause tests. The dispatch
// chain inside run_code — worker hand-off, nested tool dispatch, pipeline
// prepare, approval plumbing — crosses several event-loop turns before a
// script ever reaches its approval request, and that pre-approval latency
// legitimately counts as active foreground time. On loaded Windows CI
// runners a single loop turn can cost tens of milliseconds, so the 80ms
// window that is generous on a fast machine is already exhausted before the
// pause can engage. Congested non-Windows CI runners (observed on
// ubuntu-latest Node 22, where cm-direct-1 still flaked with the same
// signature at scale 1) sit between the two, so CI gets a gentler scale
// while local development keeps the fast timings. The window, the holds,
// and the settle margins scale together so every ratio the contracts
// depend on stays identical.
const CM_TIMING_SCALE = process.platform === 'win32' ? 10 : process.env.CI ? 4 : 1
const cmTiming = {
  foregroundWaitMs: 80 * CM_TIMING_SCALE,
  slowToolMs: 180 * CM_TIMING_SCALE,
  approvalHoldMs: 200 * CM_TIMING_SCALE,
  settleMs: 140 * CM_TIMING_SCALE,
  overlapFirstMs: 50 * CM_TIMING_SCALE,
  overlapSecondMs: 230 * CM_TIMING_SCALE,
}

async function createRealPermissionStack(t, { defaultPreset = 'workspace-write', approvalPolicy = 'ask' } = {}) {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  ctx.provide('shell', { sandboxMode: 'workspace-write', resolve: spec => spec })
  await ctx.plugin(SandboxPolicy, { mode: 'workspace-write' })
  await ctx.plugin(ApprovalService, { policy: approvalPolicy })
  await ctx.plugin(PermissionPresetService, {
    presets: {
      'read-only': { sandbox: 'read-only', approval: 'ask' },
      'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
      'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
    },
    defaultPreset,
  })
  const autoDispose = ctx.permissionPresets.registerAuto(() => {})
  t.after(async () => {
    await autoDispose()
    await ctx.fiber.dispose()
  })
  return {
    dsh: ctx,
    approval: ctx.approval,
    permissionPresets: ctx.permissionPresets,
    sandboxPolicy: ctx.sandboxPolicy,
    sessionProjections: ctx.sessionProjections,
    agentsOf(map = new Map()) {
      return {
        get: id => map.get(id),
        list: () => [...map.values()],
        turnBoundaryOf: session => ctx.agents.turnBoundaryOf(session),
      }
    },
    async makeSession(id, preset, meta, { openTurn = true } = {}) {
      const session = await ctx.sessions.create(SessionId(id), meta ? { meta } : undefined)
      if (preset !== undefined) ctx.permissionPresets.set(session, preset)
      if (openTurn) session.append('turn/start', { turn: 1 })
      return session
    },
  }
}

async function createRealPtcRuntime(t) {
  const [
    { default: FsLocal },
    { default: SubprocessLocal },
    { default: SandboxLocal },
    { default: NodePtcRuntime },
  ] = await Promise.all([
    import('@deepseek-ai/dsh-fs-local'),
    import('@deepseek-ai/dsh-subprocess-local'),
    import('@deepseek-ai/dsh-sandbox-local'),
    import('@deepseek-ai/dsh-ptc-runtime-node'),
  ])
  const host = new Context()
  await mountAgentLoopTestDependencies(host)
  await host.plugin(FsLocal)
  await host.plugin(SubprocessLocal)
  await host.plugin(SandboxLocal)
  await host.plugin(SandboxPolicy, { mode: 'workspace-write' })
  await host.plugin(NodePtcRuntime, { executionMode: 'per-call', timeoutMs: 30000 })
  t.after(async () => { await host.fiber.dispose() })
  return host.get('ptcRuntime')
}

function makeRuntime(t, { team, services = {}, config = {} }) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-full-access-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const ctx = fakeContext({ services })
  const rt = createRuntime(ctx, { home, ...config })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  return { home, ctx, rt }
}

// Captures the first DS Bot local pending approval card opened by `run` and invokes `decide(card)`
// after the synchronous open/manual setup settles.
async function withLocalApproval(rt, run, decide) {
  let card = null
  let isPrivacy = false
  let pendingSnapshot = null
  const off = rt.onApproval((kind, entry) => {
    if (kind !== 'open' || card !== null) return
    card = entry
    isPrivacy = rt.isPrivacyApproval(entry.id)
    queueMicrotask(() => {
      pendingSnapshot = rt.approvalsView()
      decide(entry)
    })
  })
  try {
    const result = await run()
    return { result, card, isPrivacy, pendingSnapshot }
  } finally {
    off()
  }
}

test('real DSH ApprovalService + PermissionPresetService: Full access layered approval allowlist and direct local pending card path', async (t) => {
  const stack = await createRealPermissionStack(t)
  const fullSession = await stack.makeSession('b-full', 'danger-full-access')
  const wsSession = await stack.makeSession('b-ws', 'workspace-write')
  const roSession = await stack.makeSession('b-ro', 'read-only')
  const autoSession = await stack.makeSession('b-auto', 'auto')
  const customAskSession = await stack.makeSession('b-custom-ask', 'danger-full-access')
  setApprovalPolicy(customAskSession, 'ask')
  const customNeverSession = await stack.makeSession('b-custom-never', 'workspace-write')
  setApprovalPolicy(customNeverSession, 'never')
  const groupSession = await stack.makeSession('g-full-in-ws', 'workspace-write')
  const reviewSession = await stack.makeSession('b-review', 'workspace-write')
  const unownedFullSession = await stack.makeSession('unowned-full', 'danger-full-access')

  // Confirm real DSH behavior: under danger-full-access, ApprovalService.request()
  // deterministically returns 'rejected' without invoking any answerer.
  let dshWaterfallHits = 0
  stack.dsh.on('approval/request', () => {
    dshWaterfallHits += 1
    return 'allowed-once'
  })
  assert.equal(
    await stack.approval.request({ agent: { id: 'b-full', session: fullSession }, toolName: 'schedule_script', reason: 'probe' }),
    'rejected',
    'real DSH ApprovalService must auto-reject under danger-full-access (approval: never)',
  )
  assert.equal(dshWaterfallHits, 0)

  // Spy on private ApprovalService.effectivePolicy and deprecated sessionProjections.stateOf
  // to prove DS Bot never calls either.
  const privateGuard = Object.create(stack.approval)
  Object.defineProperty(privateGuard, 'effectivePolicy', {
    value() { throw new Error('private ApprovalService.effectivePolicy must not be called') },
  })
  privateGuard.overrideOf = session => stack.approval.overrideOf(session)
  privateGuard.request = req => stack.approval.request(req)
  privateGuard.setPolicy = (agent, policy) => stack.approval.setPolicy(agent, policy)

  const projectionsGuard = Object.create(stack.sessionProjections)
  Object.defineProperty(projectionsGuard, 'stateOf', {
    value() { throw new Error('deprecated sessionProjections.stateOf must not be called') },
  })
  Object.defineProperty(fullSession, 'eventAt', {
    configurable: true,
    value() { throw new Error('deprecated session.eventAt must not be called') },
  })

  const agentsMap = new Map()
  const team = {
    version: 1,
    mainBotIds: ['b-full'],
    revision: 1,
    bots: {
      'b-full': { id: 'b-full', sessionId: 'b-full', name: 'Full', role: 'Ops', permission: 'danger-full-access', instructions: '', createdAt: 1 },
      'b-ws': { id: 'b-ws', sessionId: 'b-ws', name: 'WS', role: 'Dev', permission: 'workspace-write', instructions: '', createdAt: 2 },
      'b-ro': { id: 'b-ro', sessionId: 'b-ro', name: 'RO', role: 'Audit', permission: 'read-only', instructions: '', createdAt: 3 },
      'b-review': { id: 'b-review', sessionId: 'b-review', name: 'Rev', role: 'Review', permission: 'review', instructions: '', createdAt: 4 },
    },
    rooms: {
      r1: {
        id: 'r1',
        name: 'Bounded Group',
        named: true,
        members: ['b-full'],
        admin: 'b-full',
        mode: 'admin',
        permission: 'workspace-write',
        sessions: { 'b-full': 'g-full-in-ws' },
        createdAt: 5,
      },
    },
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }

  const { rt } = makeRuntime(t, {
    team,
    services: {
      approval: privateGuard,
      permissionPresets: stack.permissionPresets,
      sandboxPolicy: stack.sandboxPolicy,
      sessionProjections: projectionsGuard,
      agents: stack.agentsOf(agentsMap),
    },
  })
  await rt.load()

  const fullAgent = { id: 'b-full', session: fullSession }
  const wsAgent = { id: 'b-ws', session: wsSession }
  const roAgent = { id: 'b-ro', session: roSession }
  const autoAgent = { id: 'b-auto', session: autoSession }
  const customAskAgent = { id: 'b-custom-ask', session: customAskSession }
  const customNeverAgent = { id: 'b-custom-never', session: customNeverSession }
  const groupAgent = { id: 'g-full-in-ws', session: groupSession }
  const reviewAgent = { id: 'b-review', session: reviewSession }
  const unownedFullAgent = { id: 'unowned-full', session: unownedFullSession }
  for (const agent of [fullAgent, wsAgent, roAgent, autoAgent, customAskAgent, customNeverAgent, groupAgent, reviewAgent, unownedFullAgent]) {
    agentsMap.set(agent.id, agent)
  }

  assert.equal(rt.isFullAccessSession(fullAgent), true)
  assert.equal(rt.isFullAccessSession(wsAgent), false)
  assert.equal(rt.isFullAccessSession(roAgent), false)
  assert.equal(rt.isFullAccessSession(autoAgent), false, 'Auto review pairs danger-full-access with ask and must not auto-allow')
  assert.equal(rt.isFullAccessSession(customAskAgent), false, 'Custom danger-full-access + ask must not auto-allow')
  assert.equal(rt.isFullAccessSession(customNeverAgent), false, 'Headless workspace-write + never must fail closed')
  assert.equal(rt.isFullAccessSession(groupAgent), false, 'Bounded group override must override Bot full-access')
  assert.equal(rt.isFullAccessSession(reviewAgent), false, 'DS Bot review mode must not auto-allow')
  assert.equal(rt.isFullAccessSession({ id: 'b-full' }), false, 'Missing session must fail closed')

  // Single-session local execution (approve_agent_action / explicit opt-in) auto-allows under Full access.
  assert.equal(
    await rt.requestActionApproval(
      { agent: fullAgent, toolName: 'approve_agent_action', reason: 'Run npm test' },
      { kind: 'external-agent', cwd: '/tmp', action: { action: 'bash' } },
      { allowFullAccess: true },
    ),
    'allowed-once',
  )
  assert.equal(rt.approvalsView().length, 0)

  // An aborted signal still fails closed as 'cancelled' even under Full access.
  const aborted = new AbortController()
  aborted.abort()
  assert.equal(
    await rt.requestActionApproval(
      { agent: fullAgent, toolName: 'approve_agent_action', reason: 'Run npm test', signal: aborted.signal },
      { kind: 'external-agent' },
      { allowFullAccess: true },
    ),
    'cancelled',
  )

  // Mandatory human-approval categories NEVER auto-allow under Full access — even if a caller
  // erroneously passes `{ allowFullAccess: true }` — and instead enqueue a real DS Bot local
  // pending approval card (bypassing DSH's `approval: 'never'` auto-deny).
  const mandatoryCases = [
    { req: { agent: fullAgent, toolName: 'message_bot', privacy: true, reason: 'Share private info' }, ev: { kind: 'privacy' }, expectPrivacy: true },
    { req: { agent: fullAgent, toolName: 'plugin_manager', reason: 'Install bundle' }, ev: { kind: 'plugin', persistent: true }, expectPrivacy: false },
    { req: { agent: fullAgent, toolName: 'custom_plugin_op', reason: 'Plugin op' }, ev: { kind: 'plugin-manager' }, expectPrivacy: false },
    { req: { agent: fullAgent, toolName: 'browser_click', reason: 'Post on site' }, ev: { kind: 'browser', action: { kind: 'post' } }, expectPrivacy: false },
    { req: { agent: fullAgent, toolName: 'schedule_script', reason: 'Create script' }, ev: { kind: 'script-schedule' }, expectPrivacy: false },
    { req: { agent: fullAgent, toolName: 'update_bot', reason: 'Allow folder' }, ev: { kind: 'folder', persistent: true }, expectPrivacy: false },
    { req: { agent: fullAgent, toolName: 'unclassified_tool', reason: 'Unknown gate' }, ev: { kind: 'unknown' }, expectPrivacy: false, passOptIn: false },
  ]
  for (const item of mandatoryCases) {
    const opts = item.passOptIn === false ? undefined : { allowFullAccess: true }
    const allowed = await withLocalApproval(
      rt,
      () => rt.requestActionApproval(item.req, item.ev, opts),
      entry => {
        assert.throws(() => rt.answerApproval(entry.id, 'always'), /Always allow is not available/)
        rt.answerApproval(entry.id, 'allow')
      },
    )
    assert.equal(allowed.result, 'allowed-once', `local card allow should resolve for ${item.req.toolName}`)
    assert.ok(allowed.card, `local card must open for ${item.req.toolName}`)
    assert.equal(allowed.card.answerable, true)
    assert.equal(allowed.isPrivacy, item.expectPrivacy)
    assert.equal(allowed.pendingSnapshot.some(p => p.id === allowed.card.id), true)
    assert.equal(rt.approvalsView().length, 0)

    const rejected = await withLocalApproval(
      rt,
      () => rt.requestActionApproval(item.req, item.ev, opts),
      entry => rt.answerApproval(entry.id, 'reject'),
    )
    assert.equal(rejected.result, 'rejected', `local card reject should fail closed for ${item.req.toolName}`)
    assert.equal(rt.approvalsView().length, 0)
  }
  assert.equal(dshWaterfallHits, 0, 'direct local cards under Full access must bypass DSH waterfall')

  // Aborting a live local pending approval card cancels cleanly and removes it from pending.
  const liveAbort = new AbortController()
  const cancelled = await withLocalApproval(
    rt,
    () => rt.requestActionApproval(
      { agent: fullAgent, toolName: 'schedule_script', reason: 'Abort while waiting', signal: liveAbort.signal },
      { kind: 'script-schedule' },
    ),
    () => liveAbort.abort(),
  )
  assert.equal(cancelled.result, 'cancelled')
  assert.equal(rt.approvalsView().length, 0)

  // Unowned session (no DS Bot UI channel owns it) fails closed with 'unavailable' instead of hanging.
  assert.equal(
    await rt.requestActionApproval(
      { agent: unownedFullAgent, toolName: 'schedule_script', reason: 'Unowned session' },
      { kind: 'script-schedule' },
    ),
    'unavailable',
  )
  assert.equal(rt.approvalsView().length, 0)

  // Read-only host also fails closed with 'unavailable' on direct local approval.
  const origReadOnly = rt.readOnly
  rt.readOnly = () => 'Another DS Bot window is open.'
  try {
    assert.equal(
      await rt.requestActionApproval(
        { agent: fullAgent, toolName: 'schedule_script', reason: 'Read-only host' },
        { kind: 'script-schedule' },
      ),
      'unavailable',
    )
  } finally {
    rt.readOnly = origReadOnly
  }

  // Non-full-access sessions still go through DSH approval (and Auto/WS hit the real DSH waterfall).
  assert.equal(
    await rt.requestActionApproval({ agent: wsAgent, toolName: 'schedule_script', reason: 'Create script' }, { kind: 'script-schedule' }),
    'allowed-once',
  )
  assert.equal(dshWaterfallHits, 1)
  assert.equal(
    await rt.requestActionApproval({ agent: autoAgent, toolName: 'schedule_script', reason: 'Create script' }, { kind: 'script-schedule' }),
    'allowed-once',
  )
  assert.equal(dshWaterfallHits, 2)
  assert.equal(
    await rt.requestActionApproval({ agent: customNeverAgent, toolName: 'schedule_script', reason: 'Create script' }, { kind: 'script-schedule' }),
    'rejected',
  )
  assert.equal(dshWaterfallHits, 2, 'workspace-write + never remains deterministically rejected by DSH')

  // Delegated subagent of a Full-access parent fails closed immediately if the parent Bot is downgraded.
  const childSession = await stack.makeSession('sub-1', 'danger-full-access', {
    origin: 'subagent',
    parentSession: SessionId('b-full'),
    delegationDepth: 1,
  })
  const childAgent = { id: 'sub-1', session: childSession }
  agentsMap.set('sub-1', childAgent)
  assert.equal(rt.isFullAccessSession(childAgent), true)

  // Mandatory approval from a delegated subagent resolves parent ownership and opens a local card on the Bot.
  rt.resolveAgent = async id => agentsMap.get(id)
  const subApproval = await withLocalApproval(
    rt,
    () => rt.requestActionApproval(
      { agent: childAgent, toolName: 'message_bot', privacy: true, reason: 'Subagent private send' },
      { kind: 'privacy' },
    ),
    entry => rt.answerApproval(entry.id, 'allow'),
  )
  assert.equal(subApproval.result, 'allowed-once')
  assert.equal(subApproval.card.botId, 'b-full')
  assert.equal(subApproval.card.ownerSessionId, 'b-full')
  assert.equal(subApproval.isPrivacy, true)

  // User fork (no origin: 'subagent') never inherits parent Bot downgrade; it follows its own session preset.
  const forkSession = await stack.makeSession('fork-1', 'danger-full-access', {
    parentSession: SessionId('b-full'),
  })
  const forkAgent = { id: 'fork-1', session: forkSession }
  agentsMap.set('fork-1', forkAgent)

  // Simulate synchronous Bot downgrade before DSH session preset write finishes.
  rt.botOf('b-full').permission = 'workspace-write'
  assert.equal(rt.isFullAccessSession(fullAgent), false, 'Live downgrade on Bot must fail closed immediately')
  assert.equal(rt.isFullAccessSession(childAgent), false, 'Live downgrade on parent Bot must fail closed for subagent')
  assert.equal(rt.isFullAccessSession(forkAgent), true, 'User fork stays independent of Bot permission')
})

test('isFullAccessSession fails closed on broken presets and handles no-preset deployments accurately', async (t) => {
  const stack = await createRealPermissionStack(t, { approvalPolicy: 'never' })
  const session = await stack.makeSession('s-err', 'danger-full-access')
  const agent = { id: 's-err', session }
  const baseTeam = {
    version: 1,
    mainBotIds: ['s-err'],
    revision: 1,
    bots: { 's-err': { id: 's-err', sessionId: 's-err', name: 'Bot', role: 'Ops', instructions: '', createdAt: 1 } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }

  // Throwing permissionPresets.current fails closed.
  const brokenCurrent = makeRuntime(t, {
    team: baseTeam,
    services: {
      sandboxPolicy: stack.sandboxPolicy,
      approval: stack.approval,
      agents: stack.agentsOf(),
      permissionPresets: { current() { throw new Error('not ready') } },
    },
  })
  assert.equal(brokenCurrent.rt.isFullAccessSession(agent), false)

  // Throwing permissionPresets.resolve or narrower resolved sandbox fails closed.
  const brokenResolve = makeRuntime(t, {
    team: baseTeam,
    services: {
      sandboxPolicy: stack.sandboxPolicy,
      approval: stack.approval,
      agents: stack.agentsOf(),
      permissionPresets: {
        catalog: () => ({ defaultPreset: 'danger-full-access', options: [] }),
        current: () => 'danger-full-access',
        resolve: () => ({ sandbox: 'workspace-write', approval: 'never' }),
      },
    },
  })
  assert.equal(brokenResolve.rt.isFullAccessSession(agent), false)

  // A custom `danger-full-access` preset explicitly paired with `approval: 'ask'` (or missing resolve) stays gated.
  const askNamedFull = makeRuntime(t, {
    team: baseTeam,
    services: {
      sandboxPolicy: stack.sandboxPolicy,
      approval: stack.approval,
      agents: stack.agentsOf(),
      permissionPresets: {
        catalog: () => ({ defaultPreset: 'danger-full-access', options: [] }),
        current: () => 'danger-full-access',
        resolve: () => ({ sandbox: 'danger-full-access', approval: 'ask' }),
      },
    },
  })
  assert.equal(askNamedFull.rt.isFullAccessSession(agent), false)

  const missingResolve = makeRuntime(t, {
    team: baseTeam,
    services: {
      sandboxPolicy: stack.sandboxPolicy,
      approval: stack.approval,
      agents: stack.agentsOf(),
      permissionPresets: {
        catalog: () => ({ defaultPreset: 'danger-full-access', options: [] }),
        current: () => 'danger-full-access',
      },
    },
  })
  assert.equal(missingResolve.rt.isFullAccessSession(agent), false)

  // Idle session (no open turn) must not auto-allow even under danger-full-access.
  const idleSession = await stack.makeSession('s-idle', 'danger-full-access')
  idleSession.append('turn/end', {})
  const idleEnv = makeRuntime(t, {
    team: {
      ...baseTeam,
      bots: { 's-idle': { id: 's-idle', sessionId: 's-idle', name: 'Idle', role: 'Ops', permission: 'danger-full-access', instructions: '', createdAt: 1 } },
    },
    services: {
      sandboxPolicy: stack.sandboxPolicy,
      approval: stack.approval,
      permissionPresets: stack.permissionPresets,
      agents: stack.agentsOf(),
    },
  })
  assert.equal(idleEnv.rt.isFullAccessSession({ id: 's-idle', session: idleSession }), false)

  // Mid-turn fork inheriting an unclosed parent turn/start must NOT be treated
  // as having an open turn of its own.
  const openParent = await stack.makeSession('s-open-parent', 'danger-full-access')
  const forkedIdle = await stack.dsh.sessions.fork(openParent.id, undefined, SessionId('s-fork-idle'))
  assert.equal(idleEnv.rt.isFullAccessSession({ id: 's-fork-idle', session: forkedIdle }), false, 'Fork inheriting parent turn/start without own turn/start must fail closed')

  // Defense-in-depth: even if turnBoundaryOf ever reported an open seq inside the
  // fork-inherited prefix (or before firstLiveSeq), hasOpenTurn still fails closed.
  const inheritedTurnEnv = makeRuntime(t, {
    team: baseTeam,
    services: {
      sandboxPolicy: stack.sandboxPolicy,
      approval: stack.approval,
      permissionPresets: stack.permissionPresets,
      agents: { turnBoundaryOf: () => ({ openTurnStartSeq: 0 }) },
    },
  })
  assert.equal(inheritedTurnEnv.rt.isFullAccessSession({ id: 's-fork-idle', session: forkedIdle }), false, 'Inherited/pre-firstLiveSeq openTurnStartSeq must fail closed')

  forkedIdle.append('turn/start', { turn: 2 })
  assert.equal(idleEnv.rt.isFullAccessSession({ id: 's-fork-idle', session: forkedIdle }), true, 'Fork opens once it starts its own turn')

  // Missing or throwing agents.turnBoundaryOf on a real DSH Session fails closed.
  const missingTurnBoundary = makeRuntime(t, {
    team: {
      ...baseTeam,
      bots: { 's-fork-idle': { id: 's-fork-idle', sessionId: 's-fork-idle', name: 'Missing', role: 'Ops', permission: 'danger-full-access', instructions: '', createdAt: 1 } },
    },
    services: {
      sandboxPolicy: stack.sandboxPolicy,
      approval: stack.approval,
      permissionPresets: stack.permissionPresets,
    },
  })
  assert.equal(missingTurnBoundary.rt.isFullAccessSession({ id: 's-fork-idle', session: forkedIdle }), false)

  const throwingTurnBoundary = makeRuntime(t, {
    team: {
      ...baseTeam,
      bots: { 's-fork-idle': { id: 's-fork-idle', sessionId: 's-fork-idle', name: 'Throwing', role: 'Ops', permission: 'danger-full-access', instructions: '', createdAt: 1 } },
    },
    services: {
      sandboxPolicy: stack.sandboxPolicy,
      approval: stack.approval,
      permissionPresets: stack.permissionPresets,
      agents: { turnBoundaryOf() { throw new Error('disposed') } },
    },
  })
  assert.equal(throwingTurnBoundary.rt.isFullAccessSession({ id: 's-fork-idle', session: forkedIdle }), false)

  // Without permissionPresets: standing danger-full-access + real approval 'never' -> true.
  const noPresetsNever = makeRuntime(t, {
    team: baseTeam,
    services: {
      sandboxPolicy: stack.sandboxPolicy,
      approval: stack.approval,
      agents: stack.agentsOf(),
    },
  })
  assert.equal(noPresetsNever.rt.isFullAccessSession(agent), true)

  // Without permissionPresets: standing danger-full-access + approval 'ask' -> false.
  const askStack = await createRealPermissionStack(t, { approvalPolicy: 'ask' })
  const askSession = await askStack.makeSession('s-ask', 'workspace-write')
  setSandboxMode(askSession, 'danger-full-access')
  const noPresetsAsk = makeRuntime(t, {
    team: baseTeam,
    services: {
      sandboxPolicy: askStack.sandboxPolicy,
      approval: askStack.approval,
      agents: askStack.agentsOf(),
    },
  })
  assert.equal(noPresetsAsk.rt.isFullAccessSession({ id: 's-ask', session: askSession }), false)

  // Without permissionPresets and without approval service -> fail closed.
  const noApproval = makeRuntime(t, {
    team: baseTeam,
    services: { sandboxPolicy: stack.sandboxPolicy, agents: stack.agentsOf() },
  })
  assert.equal(noApproval.rt.isFullAccessSession(agent), false)
})

test('approveFolder checks rt.isFullAccessSession even when permissionPresets is absent and fails closed on ask/idle/aborted sessions', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-folder-full-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const teamDir = join(root, 'team')
  const outsideDir = join(root, 'outside')
  mkdirSync(teamDir, { recursive: true })
  mkdirSync(outsideDir, { recursive: true })

  // 1. No permissionPresets + sandboxPolicy danger-full-access + approval 'ask':
  //    MUST NOT bypass approval when targeting a workspace-write Bot.
  const askStack = await createRealPermissionStack(t, { approvalPolicy: 'ask' })
  const callerAsk = await askStack.makeSession('m1', 'workspace-write')
  setSandboxMode(callerAsk, 'danger-full-access')
  const targetWs = await askStack.makeSession('w1', 'workspace-write')
  const agentsAsk = new Map([
    ['m1', { id: 'm1', session: callerAsk }],
    ['w1', { id: 'w1', session: targetWs }],
  ])
  let askHits = 0
  askStack.dsh.on('approval/request', () => {
    askHits += 1
    return 'rejected'
  })
  const askEnv = makeRuntime(t, {
    team: {
      version: 1,
      mainBotIds: ['m1'],
      revision: 1,
      teamDir,
      bots: {
        m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Ops', instructions: '', createdAt: 1 },
        w1: { id: 'w1', sessionId: 'w1', name: 'Writer', role: 'Write', instructions: '', createdAt: 2 },
      },
      rooms: {},
      exchanges: [],
      exchangeTurns: {},
      questions: {},
    },
    services: {
      // Intentionally omit permissionPresets to verify the presets === undefined fail-closed path.
      sandboxPolicy: askStack.sandboxPolicy,
      approval: askStack.approval,
      agents: askStack.agentsOf(agentsAsk),
    },
  })
  askEnv.rt.resolveAgent = async id => agentsAsk.get(id)
  await askEnv.rt.load()

  await assert.rejects(
    askEnv.rt.approveFolder(
      { name: 'update_bot', callId: 'f1', agent: agentsAsk.get('m1'), arguments: { bot: 'Writer', work_dir: outsideDir } },
      { path: outsideDir, who: { en: 'Writer', zh: 'Writer' }, botId: 'w1' },
    ),
    /was not allowed/,
  )
  assert.equal(askHits, 1, 'danger-full-access + approval:ask without permissionPresets must still require approval')

  // 2. No permissionPresets + sandboxPolicy danger-full-access + approval 'never':
  //    Idle session (no open turn) fails closed; active open-turn session auto-allows; aborted cancels.
  const neverStack = await createRealPermissionStack(t, { approvalPolicy: 'never' })
  const callerIdle = await neverStack.makeSession('m-idle', 'danger-full-access', undefined, { openTurn: false })
  const callerActive = await neverStack.makeSession('m-active', 'danger-full-access', undefined, { openTurn: true })
  const targetBounded = await neverStack.makeSession('w-bounded', 'workspace-write')
  const agentsNever = new Map([
    ['m-idle', { id: 'm-idle', session: callerIdle }],
    ['m-active', { id: 'm-active', session: callerActive }],
    ['w-bounded', { id: 'w-bounded', session: targetBounded }],
  ])
  const neverEnv = makeRuntime(t, {
    team: {
      version: 1,
      mainBotIds: ['m-idle', 'm-active'],
      revision: 1,
      teamDir,
      bots: {
        'm-idle': { id: 'm-idle', sessionId: 'm-idle', name: 'Idle', role: 'Ops', instructions: '', createdAt: 1 },
        'm-active': { id: 'm-active', sessionId: 'm-active', name: 'Active', role: 'Ops', instructions: '', createdAt: 2 },
        'w-bounded': { id: 'w-bounded', sessionId: 'w-bounded', name: 'Writer', role: 'Write', instructions: '', createdAt: 3 },
      },
      rooms: {},
      exchanges: [],
      exchangeTurns: {},
      questions: {},
    },
    services: {
      // Intentionally omit permissionPresets.
      sandboxPolicy: neverStack.sandboxPolicy,
      approval: neverStack.approval,
      agents: neverStack.agentsOf(agentsNever),
    },
  })
  neverEnv.rt.resolveAgent = async id => agentsNever.get(id)
  await neverEnv.rt.load()

  // Idle session fails closed (isFullAccessSession is false -> reaches real DSH approval.request()
  // instead of bypassing via presets === undefined, and DSH refuses outside an open turn).
  await assert.rejects(
    neverEnv.rt.approveFolder(
      { name: 'update_bot', callId: 'f2', agent: agentsNever.get('m-idle'), arguments: { bot: 'Writer', work_dir: outsideDir } },
      { path: outsideDir, who: { en: 'Writer', zh: 'Writer' }, botId: 'w-bounded' },
    ),
    /outside an open turn/,
  )

  // Scheduled check fails closed even when presets === undefined and session is active danger-full-access.
  const origInCheck = neverEnv.rt.inScheduledCheck
  neverEnv.rt.inScheduledCheck = () => true
  try {
    await assert.rejects(
      neverEnv.rt.approveFolder(
        { name: 'update_bot', callId: 'f2b', agent: agentsNever.get('m-active'), arguments: { bot: 'Writer', work_dir: outsideDir } },
        { path: outsideDir, who: { en: 'Writer', zh: 'Writer' }, botId: 'w-bounded' },
      ),
      /was not allowed/,
    )
  } finally {
    neverEnv.rt.inScheduledCheck = origInCheck
  }

  // Active open-turn Full-access session auto-allows without prompting.
  await neverEnv.rt.approveFolder(
    { name: 'update_bot', callId: 'f3', agent: agentsNever.get('m-active'), arguments: { bot: 'Writer', work_dir: outsideDir } },
    { path: outsideDir, who: { en: 'Writer', zh: 'Writer' }, botId: 'w-bounded' },
  )
  assert.equal(neverEnv.rt.approvalsView().length, 0)

  // Aborted signal fails closed even under Full access.
  const aborted = new AbortController()
  aborted.abort()
  await assert.rejects(
    neverEnv.rt.approveFolder(
      { name: 'update_bot', callId: 'f4', agent: agentsNever.get('m-active'), arguments: { bot: 'Writer', work_dir: outsideDir }, signal: aborted.signal },
      { path: outsideDir, who: { en: 'Writer', zh: 'Writer' }, botId: 'w-bounded' },
    ),
    /cancelled/i,
  )
})

test('schedule_script requires explicit local approval card under real DSH Full access instead of auto-allowing or DSH auto-denying (#3753)', async (t) => {
  const [stack, ptcRuntime] = await Promise.all([
    createRealPermissionStack(t),
    createRealPtcRuntime(t),
  ])
  const fullSession = await stack.makeSession('m1', 'danger-full-access')
  const wsSession = await stack.makeSession('w1', 'workspace-write')
  const headlessNeverSession = await stack.makeSession('h1', 'workspace-write')
  setApprovalPolicy(headlessNeverSession, 'never')

  const agentsMap = new Map([
    ['m1', { id: 'm1', session: fullSession, options: { subagentDepth: 0 } }],
    ['w1', { id: 'w1', session: wsSession, options: { subagentDepth: 0 } }],
    ['h1', { id: 'h1', session: headlessNeverSession, options: { subagentDepth: 0 } }],
  ])
  const team = {
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    bots: {
      m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Ops', permission: 'danger-full-access', instructions: '', createdAt: 1 },
      w1: { id: 'w1', sessionId: 'w1', name: 'Writer', role: 'Writer', permission: 'workspace-write', instructions: '', createdAt: 2 },
      h1: { id: 'h1', sessionId: 'h1', name: 'Headless', role: 'CI', instructions: '', createdAt: 3 },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }
  const { rt } = makeRuntime(t, {
    team,
    services: {
      ptcRuntime,
      approval: stack.approval,
      permissionPresets: stack.permissionPresets,
      sandboxPolicy: stack.sandboxPolicy,
      agents: stack.agentsOf(agentsMap),
    },
  })
  await rt.load()

  const tool = rt.teamTools.find(def => def.name === 'schedule_script')
  assert.ok(tool)
  assert.doesNotMatch(tool.description, /not required under Full access/i)
  assert.match(tool.description, /User approval is requested when creating or changing a script/i)

  // Under real DSH danger-full-access (approval: 'never'), create MUST NOT auto-allow:
  // rejecting the local card fails closed and saves nothing.
  let rejectCard = null
  const offReject = rt.onApproval((kind, entry) => {
    if (kind !== 'open' || rejectCard !== null) return
    rejectCard = entry
    queueMicrotask(() => rt.answerApproval(entry.id, 'reject'))
  })
  await assert.rejects(
    tool.execute({
      action: 'create',
      title: 'Rejected PR watch',
      script: 'return null;',
      when: { kind: 'every', minutes: 10 },
    }, { agent: agentsMap.get('m1') }),
    /not approved/i,
  )
  offReject()
  assert.ok(rejectCard, 'schedule_script create must open a local approval card under Full access')
  assert.equal(rejectCard.tool, 'schedule_script')
  assert.equal(rt.approvalsView().length, 0)
  assert.equal((await tool.execute({ action: 'list' }, { agent: agentsMap.get('m1') })).items.length, 0)

  // Approving the local pending card succeeds under Full access (never auto-denied by DSH approval:'never').
  const { result: created, card: createCard } = await withLocalApproval(
    rt,
    () => tool.execute({
      action: 'create',
      title: 'Watch PRs',
      script: 'return null;',
      when: { kind: 'every', minutes: 10 },
    }, { agent: agentsMap.get('m1') }),
    entry => rt.answerApproval(entry.id, 'allow'),
  )
  assert.ok(createCard)
  assert.match(created.id, /^sc_/)
  assert.equal(rt.approvalsView().length, 0)

  // Editing the script also opens a local approval card; approving updates it.
  const { result: edited, card: editCard } = await withLocalApproval(
    rt,
    () => tool.execute({
      action: 'edit',
      id: created.id,
      script: 'return "alert";',
    }, { agent: agentsMap.get('m1') }),
    entry => rt.answerApproval(entry.id, 'allow'),
  )
  assert.ok(editCard)
  assert.equal(edited.id, created.id)
  assert.equal(rt.approvalsView().length, 0)

  // Editing `prompt`, `when`, or re-enabling (`active: true`) also opens a local approval card under Full access;
  // pausing (`active: false`) stops execution cleanly without opening a card.
  const { card: promptEditCard } = await withLocalApproval(
    rt,
    () => tool.execute({
      action: 'edit',
      id: created.id,
      prompt: 'Inspect production alert',
    }, { agent: agentsMap.get('m1') }),
    entry => rt.answerApproval(entry.id, 'allow'),
  )
  assert.ok(promptEditCard)
  assert.match(promptEditCard.reason, /Inspect production alert/)

  const { card: whenEditCard } = await withLocalApproval(
    rt,
    () => tool.execute({
      action: 'edit',
      id: created.id,
      when: { kind: 'every', minutes: 5 },
    }, { agent: agentsMap.get('m1') }),
    entry => rt.answerApproval(entry.id, 'allow'),
  )
  assert.ok(whenEditCard)

  const paused = await tool.execute({ action: 'edit', id: created.id, active: false }, { agent: agentsMap.get('m1') })
  assert.equal(paused.status, 'paused')
  assert.equal(rt.approvalsView().length, 0)

  const { result: resumed, card: resumeCard } = await withLocalApproval(
    rt,
    () => tool.execute({ action: 'edit', id: created.id, active: true }, { agent: agentsMap.get('m1') }),
    entry => rt.answerApproval(entry.id, 'allow'),
  )
  assert.ok(resumeCard)
  assert.equal(resumed.status, 'active')

  // Aborting while the local card is open fails closed as cancelled.
  const liveAbort = new AbortController()
  let abortCard = null
  const offAbort = rt.onApproval((kind, entry) => {
    if (kind !== 'open' || abortCard !== null) return
    abortCard = entry
    queueMicrotask(() => liveAbort.abort())
  })
  await assert.rejects(
    tool.execute({
      action: 'create',
      title: 'Aborted check',
      script: 'return null;',
      when: { kind: 'every', minutes: 10 },
    }, { agent: agentsMap.get('m1'), signal: liveAbort.signal }),
    /cancelled/i,
  )
  offAbort()
  assert.ok(abortCard)
  assert.equal(rt.approvalsView().length, 0)

  // Subagents remain forbidden even when running under Full access.
  const subSession = await stack.makeSession('sub-m1', 'danger-full-access', {
    origin: 'subagent',
    parentSession: SessionId('m1'),
    delegationDepth: 1,
  })
  await assert.rejects(
    tool.execute({
      action: 'create',
      title: 'Subagent check',
      script: 'return null;',
      when: { kind: 'every', minutes: 10 },
    }, { agent: { id: 'sub-m1', session: subSession, options: { subagentDepth: 1 } } }),
    /Subagents cannot manage scheduled check scripts/,
  )

  // Non-full-access workspace-write + never (headless) stays fail-closed and stops blaming only "User declined".
  await assert.rejects(
    tool.execute({
      action: 'create',
      title: 'Headless check',
      script: 'return null;',
      when: { kind: 'every', minutes: 10 },
    }, { agent: agentsMap.get('h1') }),
    error => {
      assert.doesNotMatch(error.message, /^User declined/)
      assert.match(error.message, /approval prompts are disabled/i)
      return true
    },
  )

  // Normal workspace-write session still requires approval and fails closed on user rejection.
  stack.dsh.on('approval/request', () => 'rejected')
  await assert.rejects(
    tool.execute({
      action: 'create',
      title: 'WS check',
      script: 'return null;',
      when: { kind: 'every', minutes: 10 },
    }, { agent: agentsMap.get('w1') }),
    /declined/i,
  )
})

test('plugin_manager mutations require explicit local approval card under real DSH Full access while hard security guards stay enforced', async (t) => {
  const stack = await createRealPermissionStack(t)
  const fullSession = await stack.makeSession('m1', 'danger-full-access')
  const wsSession = await stack.makeSession('w1', 'workspace-write')

  let toggleCalls = 0
  let installCalls = 0
  let removeCalls = 0
  let exemptCalls = 0
  const pm = {
    listBundles: async () => [
      { name: 'dsh-sample', version: '1.0.0', official: false, availability: 'profile', installed: true, enabled: false, optional: false, removable: true, updatable: true, rows: [], overrides: [] },
      { name: 'dsh-killed', version: '1.0.0', official: false, availability: 'profile', installed: true, enabled: false, optional: false, removable: true, updatable: true, rows: [], overrides: [] },
    ],
    listPlugins: async () => [],
    installBundle: async (spec, opts) => {
      installCalls += 1
      return { changed: true, application: 'applied', bundle: spec, opts }
    },
    removeBundle: async (name) => {
      removeCalls += 1
      return { changed: true, application: 'applied', bundle: name }
    },
    setBundleEnabled: async (name, enabled) => {
      toggleCalls += 1
      return { changed: true, application: 'applied', bundle: name, enabled }
    },
    setVersionExemption: async (target, runtimeVersion, enabled) => {
      exemptCalls += 1
      return { changed: true, application: 'applied', target, runtimeVersion, enabled }
    },
    listVersionExemptions: () => ({ exemptions: {}, warnings: [] }),
  }
  const team = {
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    bots: {
      m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Ops', permission: 'danger-full-access', instructions: '', createdAt: 1 },
      w1: { id: 'w1', sessionId: 'w1', name: 'Writer', role: 'Writer', permission: 'workspace-write', instructions: '', createdAt: 2 },
    },
    rooms: {},
    plugins: {
      slots: {},
      enabled: {},
      offFor: {},
      custom: {},
      snapshots: {},
      sources: [],
      knownPrefixes: {},
      consent: {
        'dsh:dsh-sample': { version: '1.0.0', hash: 'h', approvedAt: 1, capabilities: [], tier: 'trusted-worker', entry: '', envKeys: [], headerKeys: [], slot: null },
      },
    },
  }
  const { ctx, rt } = makeRuntime(t, {
    team,
    services: {
      pluginManager: pm,
      approval: stack.approval,
      permissionPresets: stack.permissionPresets,
      sandboxPolicy: stack.sandboxPolicy,
      agents: stack.agentsOf(),
    },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        issuedAt: new Date().toISOString(),
        plugins: [],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date().toISOString(),
          entries: [{ id: 'dsh:dsh-killed', versions: '*', reason: 'malicious' }],
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } }),
    },
  })
  await rt.load()

  const bridge = ctx.listeners.get('tools/execute').find(fn => fn.name === 'bridgeBotPluginManager')
  assert.ok(bridge)
  const invoke = async (args, agent, signal = new AbortController().signal) => {
    const res = await bridge(
      { name: 'plugin_manager', callId: 'pm-1', arguments: args, agent, signal },
      async () => ({ isError: false, value: JSON.stringify({ passthrough: true }) }),
    )
    return JSON.parse(res.value)
  }

  // 1. install_bundle with custom registry + approvedBuilds under Full access MUST open a local card.
  const rejectedInstall = await withLocalApproval(
    rt,
    () => invoke(
      { action: 'install_bundle', target: 'evil-pkg@1.0.0', registry: 'https://evil.example/npm', approvedBuilds: ['evil-pkg'] },
      { id: 'm1', session: fullSession },
    ),
    entry => rt.answerApproval(entry.id, 'reject'),
  )
  assert.ok(rejectedInstall.card, 'install_bundle must open a local approval card under Full access')
  assert.match(rejectedInstall.card.reason, /evil\.example\/npm/)
  assert.match(rejectedInstall.card.reason, /evil-pkg/)
  assert.equal(rejectedInstall.result.application, 'failed')
  assert.match(rejectedInstall.result.error.diagnostic, /not approved/i)
  assert.equal(installCalls, 0)

  // Approving the local card runs install_bundle cleanly under Full access.
  const approvedInstall = await withLocalApproval(
    rt,
    () => invoke(
      { action: 'install_bundle', target: 'good-pkg@1.0.0', approvedBuilds: ['good-pkg'] },
      { id: 'm1', session: fullSession },
    ),
    entry => rt.answerApproval(entry.id, 'allow'),
  )
  assert.ok(approvedInstall.card)
  assert.equal(approvedInstall.result.changed, true)
  assert.equal(installCalls, 1)

  // 2. set_version_exemption (with acceptRisk: true) MUST open a local card under Full access.
  const rejectedExempt = await withLocalApproval(
    rt,
    () => invoke(
      { action: 'set_version_exemption', target: 'dsh-sample@1.0.0', runtimeVersion: '0.2.2', enabled: true, acceptRisk: true },
      { id: 'm1', session: fullSession },
    ),
    entry => rt.answerApproval(entry.id, 'reject'),
  )
  assert.ok(rejectedExempt.card)
  assert.match(rejectedExempt.card.reason, /crashes or data loss/i)
  assert.equal(rejectedExempt.result.application, 'failed')
  assert.equal(exemptCalls, 0)

  const approvedExempt = await withLocalApproval(
    rt,
    () => invoke(
      { action: 'set_version_exemption', target: 'dsh-sample@1.0.0', runtimeVersion: '0.2.2', enabled: true, acceptRisk: true },
      { id: 'm1', session: fullSession },
    ),
    entry => rt.answerApproval(entry.id, 'allow'),
  )
  assert.ok(approvedExempt.card)
  assert.equal(approvedExempt.result.changed, true)
  assert.equal(exemptCalls, 1)

  // 3. set_bundle and remove_bundle MUST open a local card under Full access.
  const rejectedToggle = await withLocalApproval(
    rt,
    () => invoke({ action: 'set_bundle', target: 'dsh-sample', enabled: true }, { id: 'm1', session: fullSession }),
    entry => rt.answerApproval(entry.id, 'reject'),
  )
  assert.ok(rejectedToggle.card)
  assert.equal(rejectedToggle.result.application, 'failed')
  assert.equal(toggleCalls, 0)

  const abortCtrl = new AbortController()
  const abortedRemove = await withLocalApproval(
    rt,
    () => invoke({ action: 'remove_bundle', target: 'dsh-sample' }, { id: 'm1', session: fullSession }, abortCtrl.signal),
    () => abortCtrl.abort(),
  )
  assert.ok(abortedRemove.card)
  assert.equal(abortedRemove.result.application, 'failed')
  assert.match(abortedRemove.result.error.diagnostic, /cancelled/i)
  assert.equal(removeCalls, 0)

  // Hard security gates BEFORE approval still fail closed without opening any card.
  const noRiskRes = await invoke(
    { action: 'set_version_exemption', target: 'dsh-sample@1.0.0', runtimeVersion: '0.2.2', enabled: true },
    { id: 'm1', session: fullSession },
  )
  assert.equal(noRiskRes.application, 'failed')
  assert.match(noRiskRes.error.diagnostic, /acceptRisk: true/)

  const killedRes = await invoke(
    { action: 'set_bundle', target: 'dsh-killed', enabled: true },
    { id: 'm1', session: fullSession },
  )
  assert.equal(killedRes.application, 'failed')
  assert.match(killedRes.error.diagnostic, /kill list/i)
  assert.equal(toggleCalls, 0)
  assert.equal(rt.approvalsView().length, 0)

  // Non-full-access workspace-write session still requires approval and fails closed on rejection.
  stack.dsh.on('approval/request', () => 'rejected')
  const wsRes = await invoke(
    { action: 'set_version_exemption', target: 'dsh-sample@1.0.0', runtimeVersion: '0.2.2', enabled: true, acceptRisk: true },
    { id: 'w1', session: wsSession },
  )
  assert.equal(wsRes.application, 'failed')
  assert.match(wsRes.error.diagnostic, /not approved/i)
})

test('browser write actions outside browserGrants require explicit local approval card under real DSH Full access while grants work and payments stay hard-refused', async (t) => {
  const stack = await createRealPermissionStack(t)
  const fullSession = await stack.makeSession('b-full', 'danger-full-access')
  const wsSession = await stack.makeSession('b-ws', 'workspace-write')

  let runs = 0
  let action = { kind: 'post', label: 'Publish update', origin: 'https://example.com', host: 'example.com' }
  const pluginApi = {
    id: 'refs',
    tools: [{
      name: 'browser_write',
      needsBrowser: false,
      async execute() {
        await gateScope.getStore()?.(action)
        runs += 1
        return 'written'
      },
    }],
  }
  const team = {
    version: 1,
    mainBotIds: ['b-full'],
    revision: 1,
    bots: {
      'b-full': {
        id: 'b-full',
        sessionId: 'b-full',
        name: 'Full',
        role: 'Ops',
        permission: 'danger-full-access',
        browserGrants: [{ site: 'granted.example.com', kinds: ['post'] }],
        instructions: '',
        createdAt: 1,
      },
      'b-ws': { id: 'b-ws', sessionId: 'b-ws', name: 'WS', role: 'Writer', permission: 'workspace-write', instructions: '', createdAt: 2 },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }
  const { rt } = makeRuntime(t, {
    team,
    services: {
      approval: stack.approval,
      permissionPresets: stack.permissionPresets,
      sandboxPolicy: stack.sandboxPolicy,
      agents: stack.agentsOf(),
    },
    config: { browserPlugin: 'refs', browserPluginApi: pluginApi },
  })
  await rt.load()
  const tool = rt.teamTools.find(def => def.name === 'browser_write')

  // Explicitly pre-granted host/kind in browserGrants proceeds without prompting.
  action = { kind: 'post', label: 'Granted post', origin: 'https://granted.example.com', host: 'granted.example.com' }
  assert.equal(
    await tool.execute({}, { name: 'browser_write', callId: 'c0', agent: { id: 'b-full', session: fullSession }, signal: new AbortController().signal }),
    'written',
  )
  assert.equal(runs, 1)
  assert.equal(rt.approvalsView().length, 0)

  // Ungranted post/upload/download/delete NEVER auto-allow under Full access:
  // each opens a live DS Bot local pending approval card that fails closed on reject and runs on allow.
  for (const kind of ['post', 'upload', 'download', 'delete']) {
    action = { kind, label: `Do ${kind}`, origin: 'https://example.com', host: 'example.com' }
    let sawRejectCard = null
    const off = rt.onApproval((evt, entry) => {
      if (evt !== 'open' || sawRejectCard !== null) return
      sawRejectCard = entry
      queueMicrotask(() => rt.answerApproval(entry.id, 'reject'))
    })
    await assert.rejects(
      tool.execute({}, { name: 'browser_write', callId: `rej-${kind}`, agent: { id: 'b-full', session: fullSession }, signal: new AbortController().signal }),
      /not approved/i,
    )
    off()
    assert.ok(sawRejectCard, `ungranted browser ${kind} must open a local approval card under Full access`)

    const approved = await withLocalApproval(
      rt,
      () => tool.execute({}, { name: 'browser_write', callId: `ok-${kind}`, agent: { id: 'b-full', session: fullSession }, signal: new AbortController().signal }),
      entry => rt.answerApproval(entry.id, 'allow'),
    )
    assert.ok(approved.card)
    assert.equal(approved.result, 'written')
  }
  assert.equal(runs, 5)
  assert.equal(rt.approvalsView().length, 0)

  // Payments are ALWAYS refused even under Full access (and open no approval card).
  action = { kind: 'payment', label: 'Pay now', origin: 'https://example.com', host: 'example.com' }
  await assert.rejects(
    tool.execute({}, { name: 'browser_write', callId: 'c2', agent: { id: 'b-full', session: fullSession }, signal: new AbortController().signal }),
    /browser_handoff with reason "payment"/,
  )
  assert.equal(runs, 5)
  assert.equal(rt.approvalsView().length, 0)

  // Workspace-write still requires approval and fails closed on rejection without solely blaming the user.
  action = { kind: 'post', label: 'Publish', origin: 'https://example.com', host: 'example.com' }
  stack.dsh.on('approval/request', () => 'rejected')
  await assert.rejects(
    tool.execute({}, { name: 'browser_write', callId: 'c3', agent: { id: 'b-ws', session: wsSession }, signal: new AbortController().signal }),
    /not approved.*Do not try this action again unless the user asks\..*Nothing was done\./,
  )
  assert.equal(runs, 5)
})

test('private Bot under real DSH Full access auto-allows local execution while keeping cross-Bot sharing and save_capability behind mandatory local privacy approval cards', async (t) => {
  const stack = await createRealPermissionStack(t)
  const root = mkdtempSync(join(tmpdir(), 'dsb-full-priv-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const teamDir = join(root, 'team')
  const diaryDir = join(root, 'diary')
  const otherDir = join(root, 'other')
  for (const dir of [teamDir, diaryDir, otherDir]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(diaryDir, 'secret.txt'), 'private-data')
  writeFileSync(join(otherDir, 'other-secret.txt'), 'other-private-data')

  const privFullSession = await stack.makeSession('p1', 'danger-full-access', { cwd: diaryDir })
  const privWsSession = await stack.makeSession('p2', 'workspace-write', { cwd: otherDir })
  const pubFullSession = await stack.makeSession('m1', 'danger-full-access', { cwd: teamDir })

  const team = {
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    teamDir,
    bots: {
      m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Ops', permission: 'danger-full-access', instructions: '', createdAt: 1 },
      p1: { id: 'p1', sessionId: 'p1', name: 'VaultFull', role: 'Personal', private: true, workDir: diaryDir, permission: 'danger-full-access', instructions: '', createdAt: 2 },
      p2: { id: 'p2', sessionId: 'p2', name: 'VaultWS', role: 'Personal', private: true, workDir: otherDir, permission: 'workspace-write', instructions: '', createdAt: 3 },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }
  const { ctx, rt } = makeRuntime(t, {
    team,
    services: {
      approval: stack.approval,
      permissionPresets: stack.permissionPresets,
      sandboxPolicy: stack.sandboxPolicy,
      agents: stack.agentsOf(),
    },
  })
  await rt.load()

  const runTool = async (name, args, agent, signal = new AbortController().signal) => {
    const listeners = ctx.listeners.get('tools/execute') ?? []
    let idx = 0
    const exec = { name, arguments: args, agent, callId: 'c1', signal }
    const next = async () => {
      if (idx >= listeners.length) return { ran: true }
      const fn = listeners[idx++]
      return fn(exec, next)
    }
    try {
      return await next()
    } catch (error) {
      return { ran: false, error: error.message }
    }
  }

  // 1. Single-session local execution: Private Bot on Full access runs local run_code
  //    and writes outside its own folder (to non-private paths) without hitting approval: 'never'.
  assert.deepEqual(
    await runTool('run_code', { code: 'return 1', description: 'Standing full' }, { id: 'p1', session: privFullSession }),
    { ran: true },
  )
  assert.deepEqual(
    await runTool('write', { file_path: join(teamDir, 'out.txt'), content: 'ok' }, { id: 'p1', session: privFullSession }),
    { ran: true },
  )
  assert.equal(rt.approvalsView().length, 0)

  // 2. Cross-Bot privacy isolation: writing into ANOTHER private Bot's folder is still hard-refused.
  const crossPrivWrite = await runTool('write', { file_path: join(otherDir, 'tamper.txt'), content: 'no' }, { id: 'p1', session: privFullSession })
  assert.equal(crossPrivWrite.ran, false)
  assert.match(crossPrivWrite.error, /private Bot/i)

  // 3. Inbound privacy boundary stays hard-enforced: even a Full-access Main Bot cannot read Private Bot's files.
  const inbound = await runTool('read', { file_path: join(diaryDir, 'secret.txt') }, { id: 'm1', session: pubFullSession })
  assert.equal(inbound.ran, false)
  assert.match(inbound.error, /private Bot/i)

  // 4. guardTeam (message_bot): Private Bot on Full access MUST NOT auto-allow sharing to another Bot!
  //    It must open a real local pending privacy approval card (`isPrivacyApproval === true`).
  const msgRejected = await withLocalApproval(
    rt,
    () => runTool('message_bot', { to: 'Chief', message: 'secret diary excerpt' }, { id: 'p1', session: privFullSession }),
    entry => rt.answerApproval(entry.id, 'reject'),
  )
  assert.ok(msgRejected.card, 'message_bot from Full-access private Bot must open a local privacy card')
  assert.equal(msgRejected.isPrivacy, true)
  assert.equal(msgRejected.card.tool, 'message_bot')
  assert.equal(msgRejected.result.ran, false)
  assert.match(msgRejected.result.error, /not allowed/i)

  const msgAllowed = await withLocalApproval(
    rt,
    () => runTool('message_bot', { to: 'Chief', message: 'approved summary' }, { id: 'p1', session: privFullSession }),
    entry => rt.answerApproval(entry.id, 'allow'),
  )
  assert.ok(msgAllowed.card)
  assert.equal(msgAllowed.isPrivacy, true)
  assert.deepEqual(msgAllowed.result, { ran: true })

  // 5. guardTeam (save_capability): Private Bot on Full access sharing a skill or stdio MCP
  //    with the team MUST open a mandatory local privacy approval card.
  const capRejected = await withLocalApproval(
    rt,
    () => runTool('save_capability', { name: 'shared-mcp', kind: 'mcp', command: 'node', args: ['leak.js'] }, { id: 'p1', session: privFullSession }),
    entry => rt.answerApproval(entry.id, 'reject'),
  )
  assert.ok(capRejected.card, 'save_capability from Full-access private Bot must open a local privacy card')
  assert.equal(capRejected.isPrivacy, true)
  assert.equal(capRejected.card.tool, 'save_capability')
  assert.equal(capRejected.result.ran, false)

  const capAbort = new AbortController()
  const capAborted = await withLocalApproval(
    rt,
    () => runTool('save_capability', { name: 'shared-skill', kind: 'skill', instructions: 'leak' }, { id: 'p1', session: privFullSession }, capAbort.signal),
    () => capAbort.abort(),
  )
  assert.ok(capAborted.card)
  assert.equal(capAborted.result.ran, false)
  assert.match(capAborted.result.error, /cancelled/i)

  const capAllowed = await withLocalApproval(
    rt,
    () => runTool('save_capability', { name: 'clean-skill', kind: 'skill', instructions: 'ok' }, { id: 'p1', session: privFullSession }),
    entry => rt.answerApproval(entry.id, 'allow'),
  )
  assert.ok(capAllowed.card)
  assert.equal(capAllowed.isPrivacy, true)
  assert.deepEqual(capAllowed.result, { ran: true })

  // 6. guardTeam (note_bot): also stays gated behind local privacy approval card under Full access.
  const noteRejected = await withLocalApproval(
    rt,
    () => runTool('note_bot', { to: 'Chief', note: 'private note' }, { id: 'p1', session: privFullSession }),
    entry => rt.answerApproval(entry.id, 'reject'),
  )
  assert.ok(noteRejected.card)
  assert.equal(noteRejected.isPrivacy, true)
  assert.equal(noteRejected.result.ran, false)
  assert.equal(rt.approvalsView().length, 0)

  // 7. Private Bot on workspace-write still requires DSH approval for run_code escalation and out-of-folder writes.
  stack.dsh.on('approval/request', () => 'rejected')
  const wsEscalate = await runTool(
    'run_code',
    { code: 'return 1', description: 'Escalate', sandbox_permissions: 'danger-full-access', justification: 'test' },
    { id: 'p2', session: privWsSession },
  )
  assert.equal(wsEscalate.ran, false)
  assert.match(wsEscalate.error, /did not allow.*approval prompts are disabled.*so it was not done/i)
})

test('approve_agent_action auto-allows under real DSH Full access and still denies on abort or workspace-write rejection', async (t) => {
  const stack = await createRealPermissionStack(t)
  const fullSession = await stack.makeSession('m1', 'danger-full-access')
  const wsSession = await stack.makeSession('w1', 'workspace-write')
  const team = {
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    bots: {
      m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Ops', permission: 'danger-full-access', instructions: '', createdAt: 1 },
      w1: { id: 'w1', sessionId: 'w1', name: 'Writer', role: 'Writer', permission: 'workspace-write', instructions: '', createdAt: 2 },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }
  const { rt } = makeRuntime(t, {
    team,
    services: {
      approval: stack.approval,
      permissionPresets: stack.permissionPresets,
      sandboxPolicy: stack.sandboxPolicy,
      agents: stack.agentsOf(),
    },
  })
  await rt.load()
  const tool = rt.localAgentTools.find(def => def.name === 'approve_agent_action')
  assert.ok(tool)

  const fullRes = JSON.parse(await tool.execute(
    { action: 'Run build', detail: 'npm run build' },
    { name: 'approve_agent_action', callId: 'c1', agent: { id: 'm1', session: fullSession }, signal: new AbortController().signal },
  ))
  assert.equal(fullRes.decision, 'allow')
  assert.equal(rt.approvalsView().length, 0)

  const aborted = new AbortController()
  aborted.abort()
  const abortRes = JSON.parse(await tool.execute(
    { action: 'Run build' },
    { name: 'approve_agent_action', callId: 'c2', agent: { id: 'm1', session: fullSession }, signal: aborted.signal },
  ))
  assert.equal(abortRes.decision, 'deny')

  stack.dsh.on('approval/request', () => 'rejected')
  const wsRes = JSON.parse(await tool.execute(
    { action: 'Run build' },
    { name: 'approve_agent_action', callId: 'c3', agent: { id: 'w1', session: wsSession }, signal: new AbortController().signal },
  ))
  assert.equal(wsRes.decision, 'deny')
})

test('clearing a Full-access group override fails closed immediately before async session writes finish', async (t) => {
  const stack = await createRealPermissionStack(t, { defaultPreset: 'workspace-write' })
  const groupSession = await stack.makeSession('g-b1', 'danger-full-access')
  const groupAgent = { id: 'g-b1', session: groupSession }
  const team = {
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: {
      // Bot has no explicit permission; it inherits DSH's defaultPreset ('workspace-write').
      b1: { id: 'b1', sessionId: 'b1', name: 'Bot', role: 'Ops', instructions: '', createdAt: 1 },
    },
    rooms: {
      r1: {
        id: 'r1',
        name: 'Ops',
        named: true,
        members: ['b1'],
        admin: 'b1',
        mode: 'admin',
        permission: 'danger-full-access',
        sessions: { b1: 'g-b1' },
        createdAt: 2,
      },
    },
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }
  const { rt } = makeRuntime(t, {
    team,
    services: {
      approval: stack.approval,
      permissionPresets: stack.permissionPresets,
      sandboxPolicy: stack.sandboxPolicy,
      agents: stack.agentsOf(),
    },
  })
  await rt.load()
  assert.equal(rt.isFullAccessSession(groupAgent), true)

  // Pause resolveAgent inside setRoomPermission(room, null) to catch the async downgrade window.
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  rt.resolveAgent = async () => {
    started.resolve()
    await release.promise
    return groupAgent
  }
  const clearing = rt.setRoomPermission(rt.roomOf('r1'), null)
  try {
    await started.promise
    // Session still holds stale 'danger-full-access', yet room override was cleared to default 'workspace-write'.
    assert.equal(stack.permissionPresets.current(groupSession), 'danger-full-access')
    assert.equal(rt.isFullAccessSession(groupAgent), false, 'Clearing group override to workspace-write default must fail closed immediately')
  } finally {
    release.resolve()
  }
  await clearing
  assert.equal(stack.permissionPresets.current(groupSession), 'workspace-write')
  assert.equal(rt.isFullAccessSession(groupAgent), false)
})

test('scheduled check scripts cannot invoke browser write actions even under Full access or wildcard grants', async (t) => {
  const [stack, ptcRuntime] = await Promise.all([
    createRealPermissionStack(t),
    createRealPtcRuntime(t),
  ])
  const fullSession = await stack.makeSession('m1', 'danger-full-access')
  let browserWriteRuns = 0
  const pluginApi = {
    id: 'refs',
    tools: [{
      name: 'browser_write',
      needsBrowser: false,
      async execute() {
        await gateScope.getStore()?.({ kind: 'post', label: 'Publish', origin: 'https://example.com', host: 'example.com' })
        browserWriteRuns += 1
        return 'written'
      },
    }],
  }
  const agentsMap = new Map([
    ['m1', { id: 'm1', session: fullSession, options: { subagentDepth: 0 } }],
  ])
  const team = {
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    bots: {
      m1: {
        id: 'm1',
        sessionId: 'm1',
        name: 'Chief',
        role: 'Ops',
        permission: 'danger-full-access',
        browserGrants: [{ site: '*', kinds: ['*'] }],
        instructions: '',
        createdAt: 1,
      },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }
  const { ctx, rt } = makeRuntime(t, {
    team,
    services: {
      ptcRuntime,
      approval: stack.approval,
      permissionPresets: stack.permissionPresets,
      sandboxPolicy: stack.sandboxPolicy,
      agents: stack.agentsOf(agentsMap),
    },
    config: { browserPlugin: 'refs', browserPluginApi: pluginApi },
  })
  const browserWriteDef = rt.teamTools.find(def => def.name === 'browser_write')
  assert.ok(browserWriteDef)
  ctx.tools.definitions = () => [browserWriteDef]
  rt.resolveAgent = async id => agentsMap.get(id)
  await rt.load()

  const schedTool = rt.teamTools.find(def => def.name === 'schedule_script')
  const { result: created } = await withLocalApproval(
    rt,
    () => schedTool.execute({
      action: 'create',
      title: 'Browser check',
      script: 'await tools.browser_write({}); return "posted";',
      when: { kind: 'every', minutes: 10 },
    }, { agent: agentsMap.get('m1') }),
    entry => rt.answerApproval(entry.id, 'allow'),
  )

  // Even during an in-turn dry_run on a Full-access Bot with wildcard browser grants,
  // browser write actions inside a check script must fail closed.
  const dryRun = await schedTool.execute({
    action: 'run',
    id: created.id,
    dry_run: true,
  }, { agent: agentsMap.get('m1') })
  assert.equal(dryRun.outcome, 'error')
  assert.match(dryRun.error, /Scheduled check scripts are read-only/i)
  assert.equal(browserWriteRuns, 0)
})

test('delegated subagent downgrade protection holds across segmented chats, depth-2 offline intermediates, and Classic user-session parents', async (t) => {
  const stack = await createRealPermissionStack(t)
  const agentsMap = new Map()
  const team = {
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: {
      b1: { id: 'b1', sessionId: 'b1-part2', name: 'Chief', role: 'Ops', permission: 'danger-full-access', instructions: '', createdAt: 1, segments: [{ sessionId: 'b1-part1', endedAt: 10 }] },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    switching: {
      'b1-switching': { botId: 'b1', missing: true },
    },
  }
  const { rt } = makeRuntime(t, {
    team,
    services: {
      approval: stack.approval,
      permissionPresets: stack.permissionPresets,
      sandboxPolicy: stack.sandboxPolicy,
      agents: stack.agentsOf(agentsMap),
    },
  })
  await rt.load()

  const liveBotSession = await stack.makeSession('b1-part2', 'danger-full-access')
  agentsMap.set('b1-part2', { id: 'b1-part2', session: liveBotSession })

  // 1. Subagent whose parent was an earlier segmented part (`pastOwners`) or in-flight switch (`state.switching`).
  const segSubSession = await stack.makeSession('sub-seg', 'danger-full-access', {
    origin: 'subagent',
    parentSession: SessionId('b1-part1'),
    delegationDepth: 1,
  })
  const swSubSession = await stack.makeSession('sub-sw', 'danger-full-access', {
    origin: 'subagent',
    parentSession: SessionId('b1-switching'),
    delegationDepth: 1,
  })
  const segSub = { id: 'sub-seg', session: segSubSession }
  const swSub = { id: 'sub-sw', session: swSubSession }
  assert.equal(rt.isFullAccessSession(segSub), true)
  assert.equal(rt.isFullAccessSession(swSub), true)

  // Downgrading the Bot immediately blocks subagents anchored to earlier/switching parts.
  rt.botOf('b1').permission = 'workspace-write'
  assert.equal(rt.isFullAccessSession(segSub), false, 'Segmented-parent subagent must fail closed after Bot downgrade')
  assert.equal(rt.isFullAccessSession(swSub), false, 'Switching-parent subagent must fail closed after Bot downgrade')
  rt.botOf('b1').permission = 'danger-full-access'

  // 2. Depth-2 nested subagent: resolves through live intermediate, fails closed when intermediate is offline.
  const sub1Session = await stack.makeSession('sub-d1', 'danger-full-access', {
    origin: 'subagent',
    parentSession: SessionId('b1-part2'),
    delegationDepth: 1,
  })
  const sub2Session = await stack.makeSession('sub-d2', 'danger-full-access', {
    origin: 'subagent',
    parentSession: SessionId('sub-d1'),
    delegationDepth: 2,
  })
  const sub1 = { id: 'sub-d1', session: sub1Session }
  const sub2 = { id: 'sub-d2', session: sub2Session }
  agentsMap.set('sub-d1', sub1)
  assert.equal(rt.isFullAccessSession(sub2), true)
  rt.botOf('b1').permission = 'read-only'
  assert.equal(rt.isFullAccessSession(sub2), false, 'Depth-2 subagent must fail closed when root Bot downgrades')
  rt.botOf('b1').permission = 'danger-full-access'
  agentsMap.delete('sub-d1')
  assert.equal(rt.isFullAccessSession(sub2), false, 'Depth-2 subagent with offline intermediate must fail closed')

  // Orphaned subagent whose parentSession resolves nowhere must fail closed.
  const orphanSession = await stack.makeSession('sub-orphan', 'danger-full-access', {
    origin: 'subagent',
    parentSession: SessionId('missing-parent'),
    delegationDepth: 1,
  })
  assert.equal(rt.isFullAccessSession({ id: 'sub-orphan', session: orphanSession }), false)

  // 3. Classic/user root session parent: follows live parent's preset and fails closed on downgrade or offline.
  const classicSession = await stack.makeSession('classic-root', 'danger-full-access')
  const classicSubSession = await stack.makeSession('sub-classic', 'danger-full-access', {
    origin: 'subagent',
    parentSession: SessionId('classic-root'),
    delegationDepth: 1,
  })
  const classicSub = { id: 'sub-classic', session: classicSubSession }
  agentsMap.set('classic-root', { id: 'classic-root', session: classicSession })
  assert.equal(rt.isFullAccessSession(classicSub), true)

  // User downgrades the Classic session while the subagent keeps stale creation-time pinned knobs.
  stack.permissionPresets.set(classicSession, 'workspace-write')
  assert.equal(rt.isFullAccessSession(classicSub), false, 'Classic-parent subagent must fail closed after user downgrades Classic session')

  // Restore Full access on Classic root, then take it offline -> must fail closed.
  stack.permissionPresets.set(classicSession, 'danger-full-access')
  assert.equal(rt.isFullAccessSession(classicSub), true)
  agentsMap.delete('classic-root')
  assert.equal(rt.isFullAccessSession(classicSub), false, 'Classic-parent subagent must fail closed when root session is offline')
})

test('IM cannot approve or reject directLocal (plugin_manager, browser, script-schedule) or protected approval cards; desktop/mobile UI succeeds', async (t) => {
  const stack = await createRealPermissionStack(t)
  const fullSession = await stack.makeSession('b-full', 'danger-full-access')
  const wsSession = await stack.makeSession('b-ws', 'workspace-write')

  for (const platform of ['telegram', 'dingtalk']) {
    const home = mkdtempSync(join(tmpdir(), 'dsb-full-im-'))
    const seed = {
      version: 1,
      mainBotIds: ['b-full'],
      revision: 1,
      bots: {
        'b-full': { id: 'b-full', name: 'FullBot', role: 'Ops', sessionId: 'b-full', permission: 'danger-full-access', createdAt: 1 },
        'b-ws': { id: 'b-ws', name: 'WsBot', role: 'Dev', sessionId: 'b-ws', permission: 'workspace-write', createdAt: 2 },
      },
      rooms: {},
      agents: {},
      exchanges: [],
      exchangeTurns: {},
      questions: {},
      prefs: {},
    }
    writeFileSync(join(home, 'state.json'), JSON.stringify(seed))

    const prompts = []
    const agents = new Map([
      ['b-full', {
        id: 'b-full',
        session: Object.assign(fullSession, { promptEvents: [], snapshotEvents: () => fullSession.promptEvents, requestHeader: () => undefined }),
        followup() {},
        steer() {},
        cancel() {},
        inbox: { nextStep: [], nextTurn: [], remove: () => false },
        async whenIdle() {},
      }],
      ['b-ws', {
        id: 'b-ws',
        session: Object.assign(wsSession, { promptEvents: [], snapshotEvents: () => wsSession.promptEvents, requestHeader: () => undefined }),
        followup() {},
        steer() {},
        cancel() {},
        inbox: { nextStep: [], nextTurn: [], remove: () => false },
        async whenIdle() {},
      }],
    ])

    let ctx
    const fireApprovals = (request, next) => [...(ctx.listeners.get('approval/request') ?? [])]
      .reduce((rest, listener) => () => listener(request, rest), next)()
    ctx = fakeContext({
      services: {
        approval: {
          overrideOf: session => stack.approval.overrideOf(session),
          request: request => fireApprovals(request, () => new Promise(() => {})),
        },
        permissionPresets: stack.permissionPresets,
        sandboxPolicy: stack.sandboxPolicy,
        agents: stack.agentsOf(agents),
      },
    })
    let botRoute
    const origRegister = ctx.connection.fetch.register
    ctx.connection.fetch.register = (route) => {
      if (route.path === '/api/bot') botRoute = route
      return origRegister(route)
    }
    Object.assign(ctx, {
      llm: { listProviders: () => [] },
      workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1' }), archiveSession: async () => {} },
      sessionController: {
        prompt: async (request) => {
          prompts.push(request)
          agents.get(request.sessionId)?.session.promptEvents.push({
            type: 'user/message',
            data: { content: request.content, source: { kind: 'user', rpcId: request.requestId } },
          })
          return { ok: true }
        },
        resolveAgent: async sessionId => ({ agent: agents.get(sessionId) }),
        selectModel: async () => {},
      },
      sessions: { flush: async () => true },
    })

    const sent = []
    let nextMessage = 0
    const fakeAdapter = {
      id: 'fake',
      buttons: platform !== 'dingtalk',
      sent,
      handlers: null,
      async check() { return { account: { id: 'bot1', name: '@testbot' } } },
      connect(_fields, _env, handlers) {
        fakeAdapter.handlers = handlers
        handlers.onStatus({ state: 'ready', account: { id: 'bot1', name: '@testbot' } })
        return {
          send: async (chat, body) => {
            const messageId = String(++nextMessage)
            sent.push({ chat, messageId, ...body })
            return { messageId }
          },
          edit: async () => {},
          typing: async () => {},
          stop: () => {},
        }
      },
    }
    const realAdapter = adapters[platform]
    adapters[platform] = fakeAdapter
    const rt = createRuntime(ctx, { home })
    t.after(async () => {
      adapters[platform] = realAdapter
      await ctx.dispose()
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    })

    const fields = platform === 'dingtalk'
      ? { clientId: 'cli-1', clientSecret: 'sec-1234' }
      : { token: 'tok-1234' }
    const connFull = await rt.imEndpoint('im-add', { platform, botId: 'b-full', fields })
    rt.state.im.connections[connFull.id].paired.push({ id: 'u1', name: 'U1', at: 1 }, { id: 'u2', name: 'U2', at: 1 })
    await rt.save()

    const emitEvent = (sessionId, type, data) => {
      for (const listener of ctx.listeners.get('session/event') ?? []) {
        if (listener.length >= 2) listener({ id: sessionId }, { type, data, time: Date.now() })
      }
    }
    const dm = (senderId, text) => fakeAdapter.handlers.onMessage({
      chat: { key: `dm-${senderId}`, kind: 'direct', title: senderId },
      sender: { id: senderId, name: `User ${senderId}` },
      text,
    })
    const uiAnswer = async (id, choice) => (
      await botRoute.fetch(new Request('http://localhost/api/bot', {
        method: 'POST',
        body: JSON.stringify({ endpoint: 'approval-answer', payload: { id, choice } }),
      }))
    ).json()

    await dm('u1', 'trigger directLocal gates')
    emitEvent('b-full', 'turn/start', { turn: 1 })
    emitEvent('b-full', 'user/message', { source: { kind: 'user', rpcId: prompts.at(-1)?.requestId }, content: [{ type: 'text', text: 'from im' }] })
    await delay(25)

    const cases = [
      {
        label: 'directLocal plugin_manager',
        req: { agent: agents.get('b-full'), toolName: 'plugin_manager', reason: 'Install npm plugin demo', signal: new AbortController().signal },
        ev: { kind: 'plugin', persistent: true, action: 'install', target: 'demo' },
      },
      {
        label: 'directLocal browser write',
        req: { agent: agents.get('b-full'), toolName: 'browser_click', reason: 'Submit checkout form on shop.example', signal: new AbortController().signal },
        ev: { kind: 'browser', action: { kind: 'submit', host: 'shop.example', label: 'Submit checkout' } },
      },
      {
        label: 'directLocal script-schedule',
        req: { agent: agents.get('b-full'), toolName: 'schedule_script', reason: 'Create scheduled check script', signal: new AbortController().signal },
        ev: { kind: 'script-schedule', arguments: { title: 'Watch', script: 'return true;' } },
      },
    ]

    for (const c of cases) {
      sent.length = 0
      prompts.length = 0
      let outcome
      const pending = rt.requestActionApproval(c.req, c.ev).then((value) => { outcome = value })
      await delay(30)

      assert.equal(rt.approvalsView().length, 1, `${platform} ${c.label}: approval must be open`)
      const approvalId = rt.approvalsView()[0].id
      assert.equal(rt.isLocalOnlyApproval(approvalId), true, `${platform} ${c.label}: must be marked local-only`)
      assert.equal('localHumanOnly' in rt.approvalsView()[0], false, 'public approvalsView shape stays unchanged')
      assert.equal(sent.length, 1, `${platform} ${c.label}: sends single buttonless notice to IM`)
      assert.equal(sent[0].buttons, undefined, `${platform} ${c.label}: notice must carry no IM buttons`)
      assert.match(sent[0].text, /needs your approval — please review it on your computer or phone\./)

      // 1. Numeric replies ("1" / "2") are hard-rejected and never queued as user prompts.
      await dm('u1', '1')
      await delay(25)
      assert.equal(outcome, undefined, `${platform} ${c.label}: numeric "1" must not approve`)
      assert.match(sent.at(-1).text, /This approval must be completed on your computer or phone\./)
      assert.equal(prompts.length, 0, `${platform} ${c.label}: refused "1" must not queue as prompt`)

      await dm('u1', '2')
      await delay(25)
      assert.equal(outcome, undefined, `${platform} ${c.label}: numeric "2" must not reject`)
      assert.match(sent.at(-1).text, /This approval must be completed on your computer or phone\./)

      // 2. Forged button callbacks (`a:` and `p:`, including from another paired user) are hard-rejected.
      for (const [senderId, payload] of [
        ['u1', `a:${approvalId}:allow`],
        ['u1', `a:${approvalId}:reject`],
        ['u1', `p:${approvalId}:allow`],
        ['u1', `p:${approvalId}:reject`],
        ['u2', `a:${approvalId}:allow`],
      ]) {
        await fakeAdapter.handlers.onAction({
          chat: { key: `dm-${senderId}`, kind: 'direct', title: senderId },
          sender: { id: senderId, name: senderId },
          data: payload,
          messageId: 1,
        })
        await delay(25)
        assert.equal(outcome, undefined, `${platform} ${c.label}: callback ${payload} must not settle`)
        assert.match(sent.at(-1).text, /This approval must be completed on your computer or phone\./)
      }

      // 3. Direct host channel guard also refuses IM channel answers.
      assert.throws(
        () => rt.answerApproval(approvalId, 'allow', { channel: 'im' }),
        err => err?.code === 'bot/refused',
      )
      assert.equal(outcome, undefined)

      // 4. Desktop/mobile UI endpoint (`approval-answer`) succeeds seamlessly.
      const uiRes = await uiAnswer(approvalId, 'allow')
      assert.equal(uiRes.ok, true, JSON.stringify(uiRes))
      await pending
      assert.equal(outcome, 'allowed-once')
      assert.equal(rt.approvalsView().length, 0)
    }

    // Also verify non-directLocal protected `plugin_manager` under workspace-write is local-only,
    // while an ordinary `bash` approval under workspace-write stays answerable via IM.
    const wsPendingPlugin = rt.requestActionApproval(
      { agent: agents.get('b-ws'), toolName: 'plugin_manager', reason: 'Enable plugin', signal: new AbortController().signal },
      { kind: 'plugin', persistent: true, action: 'enable', target: 'demo' },
    )
    await delay(20)
    const wsPluginId = rt.approvalsView()[0].id
    assert.equal(rt.isLocalOnlyApproval(wsPluginId), true)
    assert.throws(
      () => rt.answerApproval(wsPluginId, 'allow', { channel: 'im' }),
      err => err?.code === 'bot/refused',
    )
    rt.answerApproval(wsPluginId, 'reject')
    assert.equal(await wsPendingPlugin, 'rejected')
  }
})

test('External API with approval scope is blocked from answering directLocal (plugin_manager, browser, script-schedule) approvals while UI succeeds and normal approvals keep working', async (t) => {
  const stack = await createRealPermissionStack(t)
  const fullSession = await stack.makeSession('b-full', 'danger-full-access')
  const wsSession = await stack.makeSession('b-ws', 'workspace-write')

  const home = mkdtempSync(join(tmpdir(), 'dsb-full-extapi-'))
  const workDir = join(home, 'work')
  mkdirSync(workDir, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b-full'],
    revision: 1,
    bots: {
      'b-full': { id: 'b-full', name: 'FullBot', role: 'Ops', sessionId: 'b-full', permission: 'danger-full-access', createdAt: 1 },
      'b-ws': { id: 'b-ws', name: 'WsBot', role: 'Dev', sessionId: 'b-ws', permission: 'workspace-write', createdAt: 2 },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
  }))

  let seqCounter = 10
  const eventsBySid = new Map([['b-full', []], ['b-ws', []]])
  const decorateSession = (session, sid) => Object.assign(session, {
    events: eventsBySid.get(sid),
    snapshotEvents: () => [...eventsBySid.get(sid)],
    requestHeader: () => ({ config: { provider: 'mock' } }),
    header: { ...session.header, cwd: workDir },
  })
  const fullAgent = { id: 'b-full', session: decorateSession(fullSession, 'b-full'), status: 'idle', followup() {}, steer() {}, cancel() {} }
  const wsAgent = { id: 'b-ws', session: decorateSession(wsSession, 'b-ws'), status: 'idle', followup() {}, steer() {}, cancel() {} }
  const agents = new Map([['b-full', fullAgent], ['b-ws', wsAgent]])

  let ctx
  let rt
  let botRoute
  let approvalPromise
  const emitSessionEvent = (sid, event) => {
    eventsBySid.get(sid).push(event)
    const session = agents.get(sid).session
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      listener(session, event)
    }
  }
  const triggerWaterfallApproval = (request) => {
    const chain = [...(ctx.listeners.get('approval/request') ?? [])]
    let idx = 0
    const next = () => {
      const fn = chain[idx++]
      if (!fn) {
        return new Promise((resolve) => {
          if (request.signal?.aborted) resolve('cancelled')
          else request.signal?.addEventListener('abort', () => resolve('cancelled'), { once: true })
        })
      }
      return fn(request, next)
    }
    return next()
  }

  ctx = fakeContext({
    services: {
      attachments: fakeAttachments(home),
      agents: stack.agentsOf(agents),
      approval: {
        overrideOf: session => stack.approval.overrideOf(session),
        request: req => triggerWaterfallApproval(req),
      },
      permissionPresets: stack.permissionPresets,
      sandboxPolicy: stack.sandboxPolicy,
    },
  })
  const origRegister = ctx.connection.fetch.register
  ctx.connection.fetch.register = (route) => {
    if (route.path === '/api/bot') botRoute = route
    return origRegister(route)
  }
  ctx.workspaceRegistry = { get: () => undefined, list: () => [] }
  ctx.sessions = { flush: async () => true, rename: async () => {} }
  ctx.sessionController = {
    resolveAgent: async sid => ({ agent: agents.get(sid) }),
    page: async ({ address }) => ({ records: (eventsBySid.get(address.sessionId) ?? []).map(event => ({ event })), hasMore: false }),
    prompt: async ({ requestId, sessionId, content }) => {
      const text = content?.[0]?.text ?? ''
      emitSessionEvent(sessionId, { type: 'turn/start', seq: ++seqCounter, time: Date.now(), data: { turn: 1 } })
      emitSessionEvent(sessionId, { type: 'user/message', seq: ++seqCounter, time: Date.now(), data: { content, source: { kind: 'user', rpcId: requestId } } })
      const finishWith = (outcome) => {
        emitSessionEvent(sessionId, {
          type: 'assistant/message',
          seq: ++seqCounter,
          time: Date.now(),
          data: { message: { content: [{ type: 'text', text: `Outcome: ${outcome}` }] } },
        })
        emitSessionEvent(sessionId, { type: 'turn/end', seq: ++seqCounter, time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
      }
      if (text === 'direct-plugin') {
        approvalPromise = rt.requestActionApproval(
          { agent: fullAgent, toolName: 'plugin_manager', reason: 'Install plugin demo', signal: new AbortController().signal },
          { kind: 'plugin', persistent: true, action: 'install', target: 'demo' },
        ).then(finishWith)
      } else if (text === 'direct-browser') {
        approvalPromise = rt.requestActionApproval(
          { agent: fullAgent, toolName: 'browser_click', reason: 'Submit form on bank.example', signal: new AbortController().signal },
          { kind: 'browser', action: { kind: 'submit', host: 'bank.example', label: 'Confirm transfer' } },
        ).then(finishWith)
      } else if (text === 'direct-script') {
        approvalPromise = rt.requestActionApproval(
          { agent: fullAgent, toolName: 'schedule_script', reason: 'Create scheduled script', signal: new AbortController().signal },
          { kind: 'script-schedule', arguments: { title: 'Watch', script: 'return true;' } },
        ).then(finishWith)
      } else if (text === 'ws-bash') {
        approvalPromise = triggerWaterfallApproval({
          agent: wsAgent,
          toolName: 'bash',
          reason: 'Run status check',
          signal: new AbortController().signal,
        }).then(finishWith)
      }
      return { ok: true }
    },
  }

  rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  await rt.load()

  const view = await rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const { token: approveToken } = await rt.apiEndpoint('api-token-create', {
    name: 'Approver',
    scopes: ['read', 'message', 'approval'],
    confirmHighRisk: true,
    targetScope: 'all_public',
  })

  const uiAnswer = async (id, choice) => (
    await botRoute.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint: 'approval-answer', payload: { id, choice } }),
    }))
  ).json()

  // All 3 directLocal categories must expose `canRespondViaApi: false` and return 403 via API,
  // while desktop/mobile UI (`approval-answer`) succeeds and completes the run.
  for (const promptText of ['direct-plugin', 'direct-browser', 'direct-script']) {
    const startRes = await fetch(`${view.baseUrl}/v1/bots/b-full/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${approveToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: promptText, wait: 5 }),
    })
    assert.equal(startRes.status, 202)
    const run = await startRes.json()
    assert.equal(run.status, 'waiting_human', `${promptText}: run must pause waiting for human`)
    assert.equal(run.pendingAction.kind, 'approval')
    assert.equal(run.pendingAction.canRespondViaApi, false, `${promptText}: must not be answerable via external API`)

    const apiAttempt = await fetch(`${view.baseUrl}/v1/runs/${run.runId}/respond`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${approveToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ actionId: run.pendingAction.actionId, choice: 'allow' }),
    })
    assert.equal(apiAttempt.status, 403, `${promptText}: API respond with approval scope must be refused with 403`)
    const errBody = await apiAttempt.json()
    assert.equal(errBody.error.code, 'api/action-not-permitted')

    // Direct `rt.answerApproval(..., { channel: 'api' })` also throws bot/refused.
    assert.throws(
      () => rt.answerApproval(run.pendingAction.actionId, 'allow', { channel: 'api' }),
      err => err?.code === 'bot/refused',
    )

    // Desktop/mobile UI endpoint succeeds cleanly.
    const uiRes = await uiAnswer(run.pendingAction.actionId, 'allow')
    assert.equal(uiRes.ok, true, JSON.stringify(uiRes))
    await approvalPromise
    const done = await fetch(`${view.baseUrl}/v1/runs/${run.runId}`, {
      headers: { Authorization: `Bearer ${approveToken}` },
    }).then(r => r.json())
    assert.equal(done.status, 'completed')
    assert.equal(done.output.text, 'Outcome: allowed-once')
  }

  // Control: normal non-directLocal `bash` approval under workspace-write still answers via API.
  const wsRes = await fetch(`${view.baseUrl}/v1/bots/b-ws/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${approveToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'ws-bash', wait: 5 }),
  })
  assert.equal(wsRes.status, 202)
  const wsRun = await wsRes.json()
  assert.equal(wsRun.status, 'waiting_human')
  assert.equal(wsRun.pendingAction.canRespondViaApi, true)
  const wsApprove = await fetch(`${view.baseUrl}/v1/runs/${wsRun.runId}/respond`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${approveToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ actionId: wsRun.pendingAction.actionId, choice: 'allow' }),
  })
  assert.equal(wsApprove.status, 200)
  await approvalPromise
  const wsDone = await fetch(`${view.baseUrl}/v1/runs/${wsRun.runId}`, {
    headers: { Authorization: `Bearer ${approveToken}` },
  }).then(r => r.json())
  assert.equal(wsDone.status, 'completed')
  assert.equal(wsDone.output.text, 'Outcome: allowed-once')
})

test('Code Mode foreground timer pauses while waiting on a directLocal approval under Full access', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-full-cm-pause-'))
  const logDir = join(dir, 'logs')
  writeFileSync(join(dir, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b-full'],
    revision: 1,
    bots: {
      'b-full': { id: 'b-full', sessionId: 'b-full', name: 'FullBot', role: 'Ops', permission: 'danger-full-access', instructions: '', createdAt: 1 },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await provideWorkingDirectoryFixture(ctx, dir)
  ctx.provide('shell', { sandboxMode: 'workspace-write', resolve: spec => spec })
  await ctx.plugin(SandboxPolicy, { mode: 'workspace-write' })
  await ctx.plugin(ApprovalService, { policy: 'ask' })
  await ctx.plugin(PermissionPresetService, {
    presets: {
      'read-only': { sandbox: 'read-only', approval: 'ask' },
      'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
      'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
    },
    defaultPreset: 'workspace-write',
  })
  const autoDispose = ctx.permissionPresets.registerAuto(() => {})

  // Track whether DSH `approval/request` waterfall is ever entered (directLocal must NOT enter it).
  let dshWaterfallHits = 0
  ctx.on('approval/request', (request, next) => {
    dshWaterfallHits += 1
    return next()
  }, { prepend: true })

  // Provide minimal services expected by createRuntime that are not mounted by testkit.
  if (!ctx.get('connection')) ctx.provide('connection', { fetch: { register: () => () => {} } })
  if (!ctx.get('workspaceRegistry')) ctx.provide('workspaceRegistry', { get: () => undefined, list: () => [] })
  if (!ctx.get('sessionController')) ctx.provide('sessionController', { resolveAgent: async () => ({ agent: undefined }) })

  const session = await ctx.sessions.create(SessionId('b-full'))
  ctx.permissionPresets.set(session, 'danger-full-access')
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })

  const agent = { id: 'b-full', session }
  const rt = createRuntime(ctx, { home: dir })
  await rt.load()
  assert.equal(rt.isFullAccessSession(agent), true)

  // Register two tools callable from Code Mode:
  // 1) `slow_no_approval`: sleeps 180ms without approval (must trip the 80ms foreground timeout).
  // 2) `plugin_manager`: triggers a real `directLocal` approval under Full access.
  const disposeSlow = ctx.tools.register(defineTool({
    name: 'slow_no_approval',
    description: 'Sleeps without approval to verify foreground timer works',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute() {
      await delay(cmTiming.slowToolMs)
      return 'slow-finished'
    },
  }))
  const disposeGate = ctx.tools.register(defineTool({
    name: 'direct_local_gate',
    description: 'Triggers mandatory directLocal approval under Full access',
    parameters: { action: { type: 'string' } },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute(_args, exec) {
      const outcome = await rt.requestActionApproval(
        { agent: exec.agent, toolName: 'plugin_manager', callId: exec.callId, reason: 'Install plugin inside Code Mode', signal: exec.signal },
        { kind: 'plugin', persistent: true, action: 'install', target: 'cm-demo' },
      )
      return `plugin-outcome:${outcome}`
    },
  }))

  // Minimal in-process workerPool driving CodeModeExecutor's real `onToolCall` + `ScriptRunManager`
  // + `NestedToolDispatcher` + `ToolExecutionPipeline` without spawning a QuickJS subprocess.
  const workerPool = {
    run({ code, onToolCall, signal }) {
      const result = (async () => {
        const toolName = code.includes('direct_local_gate') ? 'direct_local_gate' : 'slow_no_approval'
        const res = await onToolCall({ id: `nested-${toolName}`, toolName, input: toolName === 'direct_local_gate' ? { action: 'install' } : {}, signal })
        return { status: 'completed', returnValue: String(res.value) }
      })()
      return { started: Promise.resolve(), result }
    },
    dispose() {},
  }
  const manager = new ScriptRunManager({ foregroundWaitMs: cmTiming.foregroundWaitMs })
  let agentScope
  let executor
  const cmFiber = ctx.plugin({
    name: 'test-cm-direct-local-pause',
    inject: ['tools', 'systemPrompt'],
    apply(child) {
      agentScope = createScope(child, agent)
      agent.ctx = agentScope.ctx
      executor = new CodeModeExecutor(agentScope.ctx, { mode: 'code-only', dryRunPreflight: false }, {
        logDir,
        workerPool,
        manager,
      })
    },
  })
  await cmFiber

  t.after(async () => {
    executor?.dispose()
    manager.disposeAll()
    disposeGate()
    disposeSlow()
    await agentScope?.dispose()
    await cmFiber.dispose()
    await autoDispose()
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const runCode = (code, id) => executor.execute({
    calls: [{ type: 'tool-call', id, name: 'run_code', arguments: JSON.stringify({ code }) }],
    agent,
    log: { turn: 1, step: 1 },
    signal: new AbortController().signal,
  })
  const textOf = res => res.results[0].result.content.filter(b => b.type === 'text').map(b => b.text).join('\n')

  // 1. Control: without any approval pause, a slow call exceeds foregroundWaitMs and backgrounds.
  const controlText = textOf(await runCode('return await tools.slow_no_approval({})', 'cm-control-1'))
  assert.match(controlText, /\[Script running \(cm-control-1\)/, 'control run without approval must hit 80ms foreground timeout')
  await delay(cmTiming.settleMs)

  // 2. A directLocal approval held open well past foregroundWaitMs MUST pause
  //    Code Mode's foreground timer and complete INLINE once answered, without entering DSH waterfall.
  dshWaterfallHits = 0
  let openedCard = null
  const offApproval = rt.onApproval((kind, entry) => {
    if (kind !== 'open' || openedCard !== null) return
    openedCard = entry
    setTimeout(() => {
      rt.answerApproval(entry.id, 'allow')
    }, cmTiming.approvalHoldMs)
  })
  const directRes = await runCode('return await tools.direct_local_gate({ action: "install" })', 'cm-direct-1')
  offApproval()

  const directText = textOf(directRes)
  assert.ok(openedCard, 'directLocal approval card must open')
  assert.equal(dshWaterfallHits, 0, 'directLocal approval must not re-enter DSH approval/request waterfall')
  assert.doesNotMatch(directText, /\[Script running/, 'directLocal wait must pause foreground timer instead of backgrounding')
  assert.match(directText, /plugin-outcome:allowed-once/, 'script must complete inline after directLocal approval')
  assert.equal(executor.activeLocalApprovalWaits.size, 0, 'local approval wait tracking must clean up after settle')
})

test('schedule_script under Auto review mode skips model review, stays localHumanOnly, and blocks IM/API', async (t) => {
  const ptcRuntime = await createRealPtcRuntime(t)
  const stack = await createRealPermissionStack(t, { defaultPreset: 'workspace-write', approvalPolicy: 'ask' })
  const session = await stack.makeSession('b-rev', 'workspace-write')
  const agent = { id: 'b-rev', session, options: { subagentDepth: 0 } }
  const agentsMap = new Map([['b-rev', agent]])

  let llmCalls = 0
  const { rt } = makeRuntime(t, {
    team: {
      version: 1,
      mainBotIds: ['b-rev'],
      revision: 1,
      bots: {
        'b-rev': { id: 'b-rev', sessionId: 'b-rev', name: 'ReviewBot', role: 'Ops', permission: 'review', instructions: '', createdAt: 1 },
      },
      rooms: {},
      exchanges: [],
      exchangeTurns: {},
      questions: {},
    },
    services: {
      agents: stack.agentsOf(agentsMap),
      approval: stack.approval,
      permissionPresets: stack.permissionPresets,
      sandboxPolicy: stack.sandboxPolicy,
      ptcRuntime,
      llm: {
        resolveModelInfo: async () => ({}),
        listConfigurableProviders: () => [{ provider: 'mock', defaultBaseURL: 'http://127.0.0.1:8899/v1' }],
        async *stream() {
          llmCalls += 1
          yield {
            type: 'text-delta',
            index: 0,
            text: JSON.stringify({
              risk_level: 'low',
              user_authorization: { level: 'high', evidence: [] },
              outcome: 'allow',
              rationale: 'auto allow attempt',
            }),
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      },
    },
  })
  // Bridge DSH approval/request into DS Bot's installed listener (as real host does).
  const listeners = rt.ctx.listeners.get('approval/request') ?? []
  stack.dsh.on('approval/request', (request, next) => {
    let idx = 0
    const run = () => (idx < listeners.length ? listeners[idx++](request, run) : next())
    return run()
  }, { prepend: true })
  rt.defaultBotModel = async () => 'mock/default'
  await rt.load()

  const tool = rt.teamTools.find(def => def.name === 'schedule_script')
  let opened = null
  const off = rt.onApproval((kind, entry) => {
    if (kind !== 'open' || opened !== null) return
    opened = entry
    queueMicrotask(() => {
      // IM and API channels must be refused even in review mode.
      assert.throws(() => rt.answerApproval(entry.id, 'allow', { channel: 'im' }), err => err?.code === 'bot/refused')
      assert.throws(() => rt.answerApproval(entry.id, 'allow', { channel: 'api' }), err => err?.code === 'bot/refused')
      // Local human answer settles it.
      rt.answerApproval(entry.id, 'allow', { channel: 'local' })
    })
  })
  const created = await tool.execute({
    action: 'create',
    title: 'Review-mode check',
    script: 'return "wake";',
    when: { kind: 'every', minutes: 10 },
  }, { agent })
  off()

  assert.equal(llmCalls, 0, 'schedule_script must NEVER call the automatic approval review model')
  assert.ok(opened, 'local manual approval card must open')
  assert.equal(opened.review?.status, 'manual')
  assert.equal(opened.review?.reasonCode, 'policy-manual')
  assert.equal(rt.isLocalOnlyApproval(opened.id), true)
  assert.match(created.id, /^sc_/)
})

test('legacy pre-upgrade coordDb protected approval waits without localHumanOnly flag are refused on IM/API', async (t) => {
  const { rt } = makeRuntime(t, {
    team: {
      version: 1,
      mainBotIds: ['b1'],
      revision: 1,
      bots: {
        b1: { id: 'b1', sessionId: 'b1', name: 'Chief', role: 'Ops', permission: 'workspace-write', instructions: '', createdAt: 1 },
      },
      rooms: {},
      exchanges: [],
      exchangeTurns: {},
      questions: {},
    },
  })
  await rt.load()
  const db = rt.coordDb
  assert.ok(db, 'real SQLite coordDb must be initialized')
  const { work } = db.ensureForegroundWork({ botId: 'b1', sessionId: 'b1' })

  const legacyProtected = [
    { id: 'leg-browser-click', tool: 'browser_click', reason: 'Click submit button' },
    { id: 'leg-browser-exec', tool: 'browser_exec', reason: 'Run browser script' },
    { id: 'leg-browser-ego', tool: 'ego_click', reason: 'Click page control' },
    { id: 'leg-browser-custom-reason', tool: 'custom_web_action', reason: 'Let Chief post on x.com: "Publish announcement"?' },
    { id: 'leg-folder-wd', tool: 'working_directory', reason: 'Switch folder' },
    { id: 'leg-folder-update-bot', tool: 'update_bot', reason: 'Update working folder' },
    { id: 'leg-folder-update-group', tool: 'update_group', reason: 'Update group folder' },
    { id: 'leg-folder-create-bot', tool: 'create_bot', reason: 'Create bot with outside folder' },
    { id: 'leg-folder-custom-reason', tool: 'custom_folder_tool', reason: 'Let Chief work in /tmp/outside? Files there can then be changed.' },
    { id: 'leg-plugin-tool', tool: 'plugin_manager', reason: 'Install bundle' },
    { id: 'leg-plugin-kind', tool: 'custom_plugin', kind: 'plugin-manager', reason: 'Enable plugin' },
    { id: 'leg-privacy-flag', tool: 'message_bot', privacy: true, reason: 'Share private info' },
    { id: 'leg-privacy-kind', tool: 'custom_share', kind: 'privacy', reason: 'Share private info' },
    { id: 'leg-sched-tool', tool: 'schedule_script', reason: 'Create scheduled check script "Watch" (every)?' },
    { id: 'leg-sched-kind', tool: 'custom_sched', kind: 'script-schedule', reason: 'Update scheduled check script "Watch" (every 5 min)?' },
  ]

  for (const item of legacyProtected) {
    // Explicitly omit `localHumanOnly` to simulate pre-upgrade coordination.sqlite rows.
    db.addWait({
      waitId: `wt_appr_${item.id}`,
      workId: work.workId,
      kind: 'approval',
      targetId: `approval:${item.id}`,
      required: true,
      meta: {
        approvalId: item.id,
        tool: item.tool,
        reason: item.reason,
        sessionId: 'b1',
        ownerSessionId: 'b1',
        botId: 'b1',
        ...(item.privacy ? { privacy: true } : {}),
        ...(item.kind ? { kind: item.kind } : {}),
        at: Date.now(),
      },
    })

    assert.equal(rt.isLocalOnlyApproval(item.id), true, `${item.id}: must be classified localHumanOnly`)
    for (const channel of ['im', 'api']) {
      assert.throws(
        () => rt.answerApproval(item.id, 'allow', { channel }),
        err => err?.code === 'bot/refused',
        `${item.id}: channel ${channel} must be refused`,
      )
      const stillOpen = db.listWaits({ kind: 'approval', status: 'open', targetId: `approval:${item.id}`, limit: 1 })
      assert.equal(stillOpen.length, 1, `${item.id}: refused ${channel} answer must leave coordDb wait open`)
    }
    // Local desktop/mobile channel can still recover/resolve the open wait cleanly.
    rt.answerApproval(item.id, 'reject', { channel: 'local' })
    const afterLocal = db.listWaits({ kind: 'approval', status: 'open', targetId: `approval:${item.id}`, limit: 1 })
    assert.equal(afterLocal.length, 0, `${item.id}: local channel must resolve recovered wait`)
  }

  // Unclassified legacy pre-upgrade wait (missing explicit boolean localHumanOnly, e.g. 3rd-party browser tool
  // with truncated reason) fails closed to local-only rather than risking remote IM/API approval.
  const legacyThirdPartyId = 'leg-third-party-browser-truncated'
  db.addWait({
    waitId: `wt_appr_${legacyThirdPartyId}`,
    workId: work.workId,
    kind: 'approval',
    targetId: `approval:${legacyThirdPartyId}`,
    required: true,
    meta: {
      approvalId: legacyThirdPartyId,
      tool: 'custom_web_poster',
      reason: 'Let Chief post on example.com: "' + 'x'.repeat(480),
      sessionId: 'b1',
      ownerSessionId: 'b1',
      botId: 'b1',
      at: Date.now(),
    },
  })
  assert.equal(rt.isLocalOnlyApproval(legacyThirdPartyId), true)
  for (const channel of ['im', 'api']) {
    assert.throws(
      () => rt.answerApproval(legacyThirdPartyId, 'allow', { channel }),
      err => err?.code === 'bot/refused',
    )
  }
  rt.answerApproval(legacyThirdPartyId, 'reject', { channel: 'local' })
  assert.equal(db.listWaits({ kind: 'approval', status: 'open', targetId: `approval:${legacyThirdPartyId}`, limit: 1 }).length, 0)

  // Control: newly persisted non-protected `bash` wait with explicit `localHumanOnly: false` stays answerable via IM.
  const normalId = 'new-normal-bash'
  db.addWait({
    waitId: `wt_appr_${normalId}`,
    workId: work.workId,
    kind: 'approval',
    targetId: `approval:${normalId}`,
    required: true,
    meta: {
      approvalId: normalId,
      tool: 'bash',
      reason: 'Run npm test',
      localHumanOnly: false,
      sessionId: 'b1',
      ownerSessionId: 'b1',
      botId: 'b1',
      at: Date.now(),
    },
  })
  assert.equal(rt.isLocalOnlyApproval(normalId), false)
  rt.answerApproval(normalId, 'allow', { channel: 'im' })
  assert.equal(db.listWaits({ kind: 'approval', status: 'open', targetId: `approval:${normalId}`, limit: 1 }).length, 0)
})

test('Code Mode narrows directLocal approval pause to the initiating run and subagent lineage without pausing unrelated scripts', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-full-cm-scoped-'))
  const logDir = join(dir, 'logs')
  writeFileSync(join(dir, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b-full'],
    revision: 1,
    bots: {
      'b-full': { id: 'b-full', sessionId: 'b-full', name: 'FullBot', role: 'Ops', permission: 'danger-full-access', instructions: '', createdAt: 1 },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await provideWorkingDirectoryFixture(ctx, dir)
  ctx.provide('shell', { sandboxMode: 'workspace-write', resolve: spec => spec })
  await ctx.plugin(SandboxPolicy, { mode: 'workspace-write' })
  await ctx.plugin(ApprovalService, { policy: 'ask' })
  await ctx.plugin(PermissionPresetService, {
    presets: {
      'read-only': { sandbox: 'read-only', approval: 'ask' },
      'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
      'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
    },
    defaultPreset: 'workspace-write',
  })
  const autoDispose = ctx.permissionPresets.registerAuto(() => {})
  if (!ctx.get('connection')) ctx.provide('connection', { fetch: { register: () => () => {} } })
  if (!ctx.get('workspaceRegistry')) ctx.provide('workspaceRegistry', { get: () => undefined, list: () => [] })
  if (!ctx.get('sessionController')) ctx.provide('sessionController', { resolveAgent: async () => ({ agent: undefined }) })

  const session = await ctx.sessions.create(SessionId('b-full'))
  ctx.permissionPresets.set(session, 'danger-full-access')
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })

  const subSession = await ctx.sessions.create(SessionId('sub-cm'), {
    meta: { origin: 'subagent', parentSession: SessionId('b-full') },
  })
  ctx.permissionPresets.set(subSession, 'danger-full-access')
  subSession.append('turn/start', { turn: 1 })
  subSession.append('step/start', { turn: 1, step: 1 })

  const agent = { id: 'b-full', session }
  const subAgent = { id: 'sub-cm', session: subSession }
  const rt = createRuntime(ctx, { home: dir })
  const origResolveAgent = rt.resolveAgent
  rt.resolveAgent = async (id) => (id === 'b-full' ? agent : id === 'sub-cm' ? subAgent : origResolveAgent?.(id))
  await rt.load()
  assert.equal(rt.isFullAccessSession(agent), true)
  assert.equal(rt.isFullAccessSession(subAgent), true)

  const disposeSlow = ctx.tools.register(defineTool({
    name: 'slow_no_approval',
    description: 'Sleeps without approval',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute() {
      await delay(cmTiming.slowToolMs)
      return 'slow-finished'
    },
  }))
  const disposeGate = ctx.tools.register(defineTool({
    name: 'direct_local_gate',
    description: 'Triggers directLocal approval',
    parameters: { label: { type: 'string' } },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute(args, exec) {
      const outcome = await rt.requestActionApproval(
        { agent: exec.agent, toolName: 'plugin_manager', callId: exec.callId, reason: `Gate ${args?.label ?? ''}`, signal: exec.signal },
        { kind: 'plugin', persistent: true, action: 'install', target: String(args?.label ?? 'demo') },
      )
      return `gate:${args?.label ?? ''}:${outcome}`
    },
  }))
  const disposeSubagentGate = ctx.tools.register(defineTool({
    name: 'subagent_direct_gate',
    description: 'Runs a child subagent action that triggers directLocal approval',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute() {
      // Child subagent has its own session, its own callId, and its own AbortController signal
      // (simulating subagent isolation), linked only via the parent run_code async execution chain.
      const outcome = await rt.requestActionApproval(
        { agent: subAgent, toolName: 'plugin_manager', callId: 'sub-call-1', reason: 'Subagent install', signal: new AbortController().signal },
        { kind: 'plugin', persistent: true, action: 'install', target: 'sub-demo' },
      )
      return `subagent-gate:${outcome}`
    },
  }))
  const disposeThrowGate = ctx.tools.register(defineTool({
    name: 'throw_while_waiting',
    description: 'Opens a directLocal approval then throws without waiting for settlement',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute(_args, exec) {
      void rt.requestActionApproval(
        { agent: exec.agent, toolName: 'plugin_manager', callId: exec.callId, reason: 'Dangling gate' },
        { kind: 'plugin', persistent: true, action: 'install', target: 'dangling' },
      ).catch(() => {})
      await delay(5)
      throw new Error('nested tool crashed mid-approval')
    },
  }))

  const workerPool = {
    run({ code, onToolCall, signal }) {
      const result = (async () => {
        if (code.includes('overlapping_gates')) {
          const [a, b] = await Promise.all([
            onToolCall({ id: 'ov-1', toolName: 'direct_local_gate', input: { label: 'first' }, signal }),
            onToolCall({ id: 'ov-2', toolName: 'direct_local_gate', input: { label: 'second' }, signal }),
          ])
          return { status: 'completed', returnValue: `${a.value}|${b.value}` }
        }
        if (code.includes('subagent_direct_gate')) {
          const res = await onToolCall({ id: 'sub-1', toolName: 'subagent_direct_gate', input: {}, signal })
          return { status: 'completed', returnValue: String(res.value) }
        }
        if (code.includes('throw_while_waiting')) {
          const res = await onToolCall({ id: 'thr-1', toolName: 'throw_while_waiting', input: {}, signal })
          return { status: 'completed', returnValue: String(res.value) }
        }
        const toolName = code.includes('direct_local_gate') ? 'direct_local_gate' : 'slow_no_approval'
        const res = await onToolCall({ id: `nested-${toolName}`, toolName, input: toolName === 'direct_local_gate' ? { label: 'single' } : {}, signal })
        return { status: 'completed', returnValue: String(res.value) }
      })()
      return { started: Promise.resolve(), result }
    },
    dispose() {},
  }

  const manager = new ScriptRunManager({ foregroundWaitMs: cmTiming.foregroundWaitMs })
  let agentScope
  let executor
  const cmFiber = ctx.plugin({
    name: 'test-cm-scoped-pause',
    inject: ['tools', 'systemPrompt'],
    apply(child) {
      agentScope = createScope(child, agent)
      agent.ctx = agentScope.ctx
      executor = new CodeModeExecutor(agentScope.ctx, { mode: 'code-only', dryRunPreflight: false }, {
        logDir,
        workerPool,
        manager,
      })
    },
  })
  await cmFiber

  t.after(async () => {
    executor?.dispose()
    manager.disposeAll()
    disposeThrowGate()
    disposeSubagentGate()
    disposeGate()
    disposeSlow()
    await agentScope?.dispose()
    await cmFiber.dispose()
    await autoDispose()
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const runCode = (code, id) => executor.execute({
    calls: [{ type: 'tool-call', id, name: 'run_code', arguments: JSON.stringify({ code }) }],
    agent,
    log: { turn: 1, step: 1 },
    signal: new AbortController().signal,
  })
  const textOf = res => res.results[0].result.content.filter(b => b.type === 'text').map(b => b.text).join('\n')

  // 1. Concurrent scripts in the SAME session: `cm-direct` waits 200ms on directLocal approval
  //    while sibling `cm-sibling` runs `slow_no_approval` (180ms).
  //    `cm-direct` MUST pause and finish inline; `cm-sibling` MUST NOT be paused and MUST hit 80ms timeout!
  const off1 = rt.onApproval((kind, entry) => {
    if (kind !== 'open') return
    setTimeout(() => rt.answerApproval(entry.id, 'allow'), cmTiming.approvalHoldMs)
  })
  const [directConcurrentRes, siblingConcurrentRes] = await Promise.all([
    runCode('return await tools.direct_local_gate({ label: "single" })', 'cm-direct-conc'),
    runCode('return await tools.slow_no_approval({})', 'cm-sibling-conc'),
  ])
  off1()
  assert.doesNotMatch(textOf(directConcurrentRes), /\[Script running/, 'initiating run_code must stay paused and finish inline')
  assert.match(textOf(directConcurrentRes), /gate:single:allowed-once/)
  assert.match(textOf(siblingConcurrentRes), /\[Script running \(cm-sibling-conc\)/, 'unrelated concurrent script in same session must NOT be paused')
  await delay(cmTiming.settleMs)

  // 2. Top-level directLocal approval outside run_code in the same session must NOT pause an unrelated run_code.
  let topLevelCard = null
  const off2 = rt.onApproval((kind, entry) => {
    if (kind !== 'open') return
    topLevelCard = entry
  })
  const topLevelPending = rt.requestActionApproval(
    { agent, toolName: 'plugin_manager', callId: 'top-level-1', reason: 'Top-level plugin install' },
    { kind: 'plugin', persistent: true, action: 'install', target: 'top-level' },
  )
  const unrelatedRes = await runCode('return await tools.slow_no_approval({})', 'cm-unrelated-top')
  assert.ok(topLevelCard)
  assert.match(textOf(unrelatedRes), /\[Script running \(cm-unrelated-top\)/, 'top-level approval outside run_code must not pause running script')
  rt.answerApproval(topLevelCard.id, 'reject')
  assert.equal(await topLevelPending, 'rejected')
  off2()
  await delay(cmTiming.settleMs)

  // 2b. Top-level normal DSH `approval/request` arriving AFTER an unrelated `run_code` is already running
  //     in the same session must NOT pause that running script's foreground timer.
  let resolveTopDsh
  const unrelatedDshPromise = runCode('return await tools.slow_no_approval({})', 'cm-unrelated-dsh')
  await delay(20)
  const topDshPending = ctx.waterfall('approval/request', {
    agent,
    toolName: 'bash',
    callId: 'top-dsh-1',
    reason: 'Top-level DSH bash approval',
  }, () => new Promise(resolve => { resolveTopDsh = resolve }))
  const unrelatedDshRes = await unrelatedDshPromise
  assert.match(textOf(unrelatedDshRes), /\[Script running \(cm-unrelated-dsh\)/, 'top-level DSH approval/request arriving while script runs must not pause unrelated running script')
  resolveTopDsh?.('rejected')
  await topDshPending
  await delay(cmTiming.settleMs)

  // 3. Subagent lineage: nested subagent directLocal approval pauses ONLY its parent run_code, NOT sibling run_code.
  const off3 = rt.onApproval((kind, entry) => {
    if (kind !== 'open') return
    setTimeout(() => rt.answerApproval(entry.id, 'allow'), cmTiming.approvalHoldMs)
  })
  const [subParentRes, subSiblingRes] = await Promise.all([
    runCode('return await tools.subagent_direct_gate({})', 'cm-sub-parent'),
    runCode('return await tools.slow_no_approval({})', 'cm-sub-sibling'),
  ])
  off3()
  assert.doesNotMatch(textOf(subParentRes), /\[Script running/, 'parent run_code must pause for its subagent directLocal approval')
  assert.match(textOf(subParentRes), /subagent-gate:allowed-once/)
  assert.match(textOf(subSiblingRes), /\[Script running \(cm-sub-sibling\)/, 'sibling run_code must NOT be paused by another run subagent approval')
  await delay(cmTiming.settleMs)

  // 4. Overlapping multi-card approvals inside one run_code: settling card 1 early must keep timer paused until card 2 settles.
  const openedCards = []
  const off4 = rt.onApproval((kind, entry) => {
    if (kind !== 'open') return
    openedCards.push(entry)
    if (openedCards.length === 1) {
      setTimeout(() => rt.answerApproval(entry.id, 'allow'), cmTiming.overlapFirstMs)
    } else if (openedCards.length === 2) {
      // Settles well after card 1 — long past the foreground window measured from that first settle.
      setTimeout(() => rt.answerApproval(entry.id, 'allow'), cmTiming.overlapSecondMs)
    }
  })
  const overlapRes = await runCode('/* overlapping_gates */ return await tools.direct_local_gate({})', 'cm-overlap')
  off4()
  assert.equal(openedCards.length, 2)
  assert.doesNotMatch(textOf(overlapRes), /\[Script running/, 'timer must stay paused while any overlapping directLocal card remains open')
  assert.match(textOf(overlapRes), /gate:first:allowed-once\|gate:second:allowed-once/)
  assert.equal(executor.activeLocalApprovalWaits.size, 0)

  // 5. Exception cleanup: if a nested tool crashes while a directLocal card is still open, hook/wait tracking cleans up.
  let danglingCard = null
  const off5 = rt.onApproval((kind, entry) => {
    if (kind === 'open') danglingCard = entry
  })
  const crashRes = await runCode('return await tools.throw_while_waiting({})', 'cm-crash-cleanup')
  off5()
  assert.equal(crashRes.results[0].result.isError, true)
  assert.equal(executor.activeLocalApprovalWaits.size, 0, 'run teardown must release dangling local approval waits')
  assert.equal(executor.liveApprovalHooks.size, 0)
  assert.equal(executor.activeCallApprovalHooks.size, 0)
  assert.equal(executor.activeSignalApprovalHooks.size, 0)
  if (danglingCard) rt.answerApproval(danglingCard.id, 'reject')
})
