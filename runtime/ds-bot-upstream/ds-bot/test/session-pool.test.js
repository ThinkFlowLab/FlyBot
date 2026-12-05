import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Context, symbols } from '@deepseek-ai/cordis'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionController from '@deepseek-ai/dsh-api-session-controller'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import SqliteSessionQueryEngine from '@deepseek-ai/dsh-session-query-sqlite'
import SessionTitleService from '@deepseek-ai/dsh-session-title'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import { createRuntime } from '../index.js'

const SessionPersistence = typeof Jsonl.apply === 'function' ? Jsonl : Jsonl.default

const tempDirs = []
after(() => {
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }) } catch {}
  }
})

const settle = async (check, ms = 5000, label = 'condition not reached') => {
  const until = Date.now() + ms
  while (!check() && Date.now() < until) await delay(15)
  assert.ok(check(), typeof label === 'function' ? label() : label)
}

const textOf = message => (message?.content ?? []).map(block => block.text ?? '').join('\n')
// Tracks real unhashed SessionIds whose turn/end event has fired on each test host
// (LlmAdapter.stream receives a hashed sessionId, so seenPrompts keys are not raw SessionIds).
const completedTurnsByRoot = new WeakMap()

// Boots a real DSH 0.2.2-rc.5 host stack (JSONL persistence on disk, SQLite
// SessionQuery, WorkspaceRegistry, SessionTitle, AgentRegistry, AgentLoop,
// TypertRegistry, and the REAL SessionController Cordis Service).
async function createRealDshHost(t, {
  idleUnloadMs = 60_000,
  sessionIdleSweepMs = 50,
  holdTurnFor,
  onStream,
  existingHome,
  existingRootDir,
  extraProviders = [],
} = {}) {
  const baseDir = existingRootDir ?? mkdtempSync(join(tmpdir(), 'ds-bot-pool-'))
  if (!existingRootDir) tempDirs.push(baseDir)
  const home = existingHome ?? join(baseDir, 'bot-home')
  const dshDir = join(baseDir, 'dsh')
  const teamDir = join(baseDir, 'team')
  mkdirSync(home, { recursive: true })
  mkdirSync(teamDir, { recursive: true })

  const root = new Context()
  await mountAgentLoopTestDependencies(root)
  await root.plugin(Storage)
  await root.plugin(StorageJson, { root: join(dshDir, 'storage') })
  await root.plugin(StorageDomain, { backend: 'json' })
  await root.plugin(SessionPersistence, { root: join(dshDir, 'sessions') })
  await root.plugin(SqliteSessionQueryEngine, { path: ':memory:', openAt: 'never' })
  await root.plugin(SessionTitleService, { fallbackMaxWords: 8, fallbackMaxBytes: 120, maxTitleBytes: 120 })
  await root.plugin(WorkspaceRegistry)

  const seenPrompts = new Map()
  const seenSystems = new Map()
  const completedTurns = new Set()
  root.on('session/event', (session, event) => {
    if (event?.type === 'turn/end' && typeof session?.id === 'string') completedTurns.add(session.id)
  })
  completedTurnsByRoot.set(root, completedTurns)
  const holdGate = Promise.withResolvers()
  const holdStarted = Promise.withResolvers()
  let heldOnce = false

  class PoolTestAdapter extends LlmAdapter {
    async listModels(provider) {
      return [{ provider, id: 'm1', name: 'm1', inputModalities: ['text'], context: { contextWindow: 128_000 } }]
    }
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 128_000 } }
    }
    async *stream(options) {
      const history = options.messages.map(m => ({ role: m.role, text: textOf(m) }))
      const list = seenPrompts.get(options.sessionId) ?? []
      list.push(history)
      seenPrompts.set(options.sessionId, list)
      const sysText = options.messages.filter(m => m.role === 'system').map(textOf).join('\n')
      const sysList = seenSystems.get(options.sessionId) ?? []
      sysList.push(sysText)
      seenSystems.set(options.sessionId, sysList)
      onStream?.(options)

      const lastUser = options.messages.findLast(m => m.role === 'user')
      const lastText = textOf(lastUser)

      if (holdTurnFor && !heldOnce && lastText.includes(holdTurnFor)) {
        heldOnce = true
        holdStarted.resolve(options.sessionId)
        await new Promise((resolve) => {
          if (options.signal?.aborted) { resolve(); return }
          const onAbort = () => resolve()
          options.signal?.addEventListener('abort', onAbort, { once: true })
          holdGate.promise.then(() => {
            options.signal?.removeEventListener('abort', onAbort)
            resolve()
          })
        })
        if (options.signal?.aborted) {
          yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'aborted' } } }
          return
        }
      }

      const reply = `Reply(${options.sessionId}): ${lastText.slice(-80)}`
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: reply }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  root.llm.registerAdapter(['pool-test', ...extraProviders], new PoolTestAdapter())
  await mountAgentLoopTestHarness(root)

  const defaultSelection = { provider: 'pool-test', model: 'm1' }
  root.provide('agentDefaultModel', {
    currentSelection: () => ({ ...defaultSelection }),
    saveSelection: async (next) => { Object.assign(defaultSelection, next) },
  })
  root.provide('connection', {
    fetch: { register: () => () => {} },
    listen: () => () => {},
  })

  // Real TypertRegistry + minimal non-core providers required to mount the real
  // `@deepseek-ai/dsh-api-session-controller` Service.
  await root.plugin(TypertRegistry)
  root.provide('typertGateway', {})
  root.provide('remoteAccess', { allows: () => true })
  root.provide('attachments', {
    imageLimits: {
      maxImageBytes: 5_000_000,
      maxImagesPerMessage: 4,
      maxMessageImageBytes: 20_000_000,
      maxImagePixels: 16_000_000,
      maxImageDimension: 4096,
      mediaTypes: ['image/png'],
    },
    admitPromptContent: async content => content,
  })
  let fileUploadResolver
  root.provide('fileUploads', {
    registerAgentResolver: (fn) => {
      fileUploadResolver = fn
      return () => { if (fileUploadResolver === fn) fileUploadResolver = undefined }
    },
    resolve: () => undefined,
    bindPrompt: () => ({ commit() {}, [Symbol.dispose]() {} }),
  })
  const activeSkills = new Map()
  root.provide('skills', {
    register: (skill) => {
      const list = activeSkills.get(skill.name) ?? []
      list.push(skill)
      activeSkills.set(skill.name, list)
      return () => {
        const cur = activeSkills.get(skill.name)
        if (!cur) return
        const idx = cur.indexOf(skill)
        if (idx >= 0) cur.splice(idx, 1)
        if (cur.length === 0) activeSkills.delete(skill.name)
      }
    },
  })
  root.provide('fs', {
    processPathFromHostPath: p => p,
    processPath: p => p,
    resolve: async p => p,
  })
  await root.plugin(SessionController, { nativeOpen: false })

  // Spy on underlying DSH ApiSessionAgentController prototype methods before DS Bot
  // installs its own-property wrappers on the controller instance: team Sessions
  // routed through SessionPool must never fall through to unmanaged DSH activations.
  const controllerTarget = root.sessionController[symbols.original] ?? root.sessionController
  const dshFallthrough = { resolveAgent: 0, resolveObservedAgent: 0, create: 0, fork: 0 }
  const origAgentsResolve = controllerTarget.agents.resolveAgent
  const origAgentsResolveObserved = controllerTarget.agents.resolveObservedAgent
  const origCommandsCreate = controllerTarget.commands.create
  const origCommandsFork = controllerTarget.commands.fork
  controllerTarget.agents.resolveAgent = function (...args) {
    dshFallthrough.resolveAgent += 1
    return origAgentsResolve.apply(this, args)
  }
  controllerTarget.agents.resolveObservedAgent = function (...args) {
    dshFallthrough.resolveObservedAgent += 1
    return origAgentsResolveObserved.apply(this, args)
  }
  controllerTarget.commands.create = function (...args) {
    dshFallthrough.create += 1
    return origCommandsCreate.apply(this, args)
  }
  controllerTarget.commands.fork = function (...args) {
    dshFallthrough.fork += 1
    return origCommandsFork.apply(this, args)
  }

  const workspace = await root.workspaceRegistry.resolveByPath(teamDir) ?? await root.workspaceRegistry.create(teamDir, 'DS Bot')

  const mountPlugin = async (opts = {}) => {
    let mountedRt
    const plugin = {
      name: 'ds-bot-test-wrapper',
      inject: ['llm', 'tools', 'systemPrompt', 'sessionController', 'sessions', 'sessionTitle', 'workspaceRegistry', 'connection'],
      apply(ctx) {
        mountedRt = createRuntime(ctx, {
          home,
          idleUnloadMs: opts.idleUnloadMs ?? idleUnloadMs,
          sessionIdleSweepMs: opts.sessionIdleSweepMs ?? sessionIdleSweepMs,
          memory: false,
        })
      },
    }
    const mountedFiber = root.plugin(plugin)
    await settle(() => mountedRt !== undefined, 2000, 'runtime created')
    return { fiber: mountedFiber, rt: mountedRt }
  }

  const { fiber, rt } = await mountPlugin()
  t.after(async () => {
    await root.fiber.dispose()
  })

  return {
    root,
    fiber,
    rt,
    mountPlugin,
    controllerTarget,
    getFileUploadResolver: () => fileUploadResolver,
    dshFallthrough,
    home,
    baseDir,
    teamDir,
    workspace,
    seenPrompts,
    seenSystems,
    activeSkills,
    holdGate,
    holdStarted,
  }
}

let nextReqId = 0
const sendUser = (root, sessionId, text) => root.sessionController.prompt({
  sessionId,
  content: [{ type: 'text', text }],
  requestId: `req-${++nextReqId}`,
}, new AbortController().signal)

const promptHistory = (seenPrompts) => [...seenPrompts.values()].flat()

const waitKickoffs = async (root, rt, _seenPrompts, sessionIds, label = 'kickoffs settled') => {
  const completedTurns = completedTurnsByRoot.get(root)
  await settle(
    () => rt.sessionPoolStats().activeLeases === 0
      && sessionIds.every(id => completedTurns?.has(id) === true)
      && sessionIds.every(id => (root.agents.get(id)?.status ?? 'idle') === 'idle'),
    5000,
    () => `${label}: activeLeases=${rt.sessionPoolStats().activeLeases} completed=${JSON.stringify([...(completedTurns ?? [])])} expected=${JSON.stringify(sessionIds)} statuses=${JSON.stringify(sessionIds.map(id => root.agents.get(id)?.status))}`,
  )
}

test('real DSH SessionController: idle Bots, groups, and forked tasks automatically unload to 0 live Agents and transparently resume with full history', async (t) => {
  const { root, rt, seenPrompts, dshFallthrough } = await createRealDshHost(t, {
    idleUnloadMs: 250,
    sessionIdleSweepMs: 40,
  })
  await rt.load()

  // Create 8 Bots via DS Bot (all routed through createManagedSession -> owned handles).
  const bots = []
  for (let i = 0; i < 8; i += 1) {
    const bot = await rt.createBot({ name: `Worker ${i}`, role: 'Engineer', model: 'pool-test/m1' })
    bots.push(bot)
  }
  const firstBot = bots[0]
  const firstSid = rt.chatOf(firstBot.id)

  // Wait for initial kickoff greetings to finish, then send a concrete turn on Bot 0.
  await waitKickoffs(root, rt, seenPrompts, bots.map(b => rt.chatOf(b.id)))
  await sendUser(root, firstSid, 'Remember secret token ALPHA-99')
  await settle(
    () => promptHistory(seenPrompts).some(msgs => msgs.some(m => m.text.includes('ALPHA-99')))
      && root.agents.get(firstSid)?.status === 'idle',
    4000,
    'first turn completed',
  )

  // Fork Bot 0's session into a background task through SessionPool.
  const forked = await rt.forkManagedSession({ sessionId: firstSid })
  assert.ok(forked.sessionId && forked.sessionId !== firstSid, 'forked session created')
  assert.equal(dshFallthrough.create, 0, 'create went through SessionPool, not raw SessionCommandController')
  assert.equal(dshFallthrough.fork, 0, 'fork went through SessionPool, not raw SessionCommandController')

  // Create a group chat across 2 Bots.
  const room = await rt.createRoom({ members: [bots[1].id, bots[2].id], name: 'Ops' })
  assert.ok(room.id)
  await settle(
    () => root.agents.list().every(a => a.status === 'idle')
      && rt.sessionPoolStats().activeLeases === 0
      && rt.sessionPoolStats().owned === root.agents.list().length,
    4000,
    'all turns idle and owned',
  )
  assert.equal(rt.sessionPoolStats().owned, root.agents.list().length, 'every live agent is owned by SessionPool')

  // Wait for automatic idle unload sweep to reclaim ALL dormant Agents and Sessions.
  await settle(
    () => root.agents.list().length === 0 && root.sessions.list().length === 0,
    4000,
    'all idle agents and sessions unloaded from V8 memory',
  )
  assert.equal(rt.sessionPoolStats().owned, 0)
  assert.ok(rt.sessionPoolStats().unloadedCount >= 10, `expected >=10 unloaded handles, got ${rt.sessionPoolStats().unloadedCount}`)

  // Send a second message to Bot 0 via real `sessionController.prompt`: must transparently
  // resume from JSONL on disk with full prior history intact (`ALPHA-99` present!).
  const resumedBefore = rt.sessionPoolStats().resumedCount
  await sendUser(root, firstSid, 'What was the secret token?')
  await settle(
    () => promptHistory(seenPrompts).some(msgs => msgs.some(m => m.text.includes('What was the secret token?')))
      && root.agents.get(firstSid)?.status === 'idle',
    4000,
    'resumed turn completed',
  )
  assert.ok(
    promptHistory(seenPrompts).some(msgs => msgs.some(m => m.text.includes('What was the secret token?')) && msgs.some(m => m.text.includes('ALPHA-99'))),
    'resumed Agent restored full prior conversation history from JSONL',
  )
  assert.equal(rt.sessionPoolStats().resumedCount, resumedBefore + 1)
  assert.equal(dshFallthrough.resolveAgent, 0, 'prompt resumed through SessionPool, never raw ApiSessionAgentController')
  assert.equal(root.agents.list().length, 1, 'only the messaged Bot woke; all other Bots stay cold at 0 RAM')

  // After going idle again, the resumed Bot unloads cleanly a second time.
  await settle(() => root.agents.list().length === 0, 4000, 'resumed Bot unloaded again after idle')
})

test('real DSH SessionController: cold reads (boot catchUp, capabilities, chatPage, roomChat, readSessionHeader/Seq/Folder/Inbox, stopChat) wake 0 Agents', async (t) => {
  const { root, rt, baseDir, home, seenPrompts } = await createRealDshHost(t, {
    idleUnloadMs: 60_000,
    sessionIdleSweepMs: 60_000,
  })
  await rt.load()

  const bot = await rt.createBot({ name: 'Reader', role: 'Analyst', model: 'pool-test/m1' })
  const peer = await rt.createBot({ name: 'Peer', role: 'QA', model: 'pool-test/m1' })
  const sid = rt.chatOf(bot.id)
  const peerSid = rt.chatOf(peer.id)
  await waitKickoffs(root, rt, seenPrompts, [sid, peerSid])

  await sendUser(root, sid, 'Archive test line')
  await settle(
    () => promptHistory(seenPrompts).some(msgs => msgs.some(m => m.text.includes('Archive test line')))
      && root.agents.get(sid)?.status === 'idle',
    4000,
    'turn completed',
  )
  const room = await rt.createRoom({ members: [bot.id, peer.id], name: 'Review' })
  await settle(() => root.agents.list().every(a => a.status === 'idle'), 4000, 'all idle')

  // Unload all Agents to cold disk state.
  await rt.evictIdleSessions({ idleUnloadMs: 0 })
  assert.equal(root.agents.list().length, 0)
  assert.equal(root.sessions.list().length, 0)

  // Exercise every cold-read & live-only path — NONE may wake any Agent!
  const header = await rt.readSessionHeader(sid)
  assert.equal(header?.id, sid)
  assert.ok(header?.cwd)

  const seq = await rt.readSessionSeq(sid)
  assert.ok(typeof seq === 'number' && seq > 1, `expected cold seq > 1, got ${seq}`)

  const folder = await rt.readSessionFolder(sid)
  assert.ok(typeof folder === 'string' && folder.length > 0)

  const inbox = await rt.readSessionInbox(sid)
  assert.equal(inbox?.live, false)
  assert.equal(inbox?.inboxPresent, true)

  const page = await rt.chatPage(bot.id)
  assert.ok(page.items.length > 0, 'chatPage returned persisted items cold')

  const roomPage = await rt.channelCall('room-chat', { roomId: room.id })
  assert.equal(roomPage.ok, true)

  const stopped = await rt.stopChat(bot.id)
  assert.equal(stopped, false)

  assert.equal(root.agents.list().length, 0, 'all cold reads woke 0 Agents')
  assert.equal(root.sessions.list().length, 0, 'all cold reads published 0 live Sessions')

  // Simulate a fresh restart on the same disk state with a Bot that has attached capabilities:
  // boot-time `capabilities` startup and `memory-review` catchUp must wake 0 dormant Bots.
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    ...rt.state,
    capabilities: {
      'skill-a': { kind: 'skill', name: 'skill-a', content: 'Be helpful.', updatedAt: 1 },
    },
    bots: {
      ...rt.state.bots,
      [bot.id]: { ...rt.state.bots[bot.id], capabilities: ['skill-a'] },
    },
  }))
  await root.fiber.dispose()

  const restarted = await createRealDshHost(t, {
    existingHome: home,
    existingRootDir: baseDir,
    idleUnloadMs: 60_000,
    sessionIdleSweepMs: 60_000,
  })
  await restarted.rt.load()
  await delay(120)
  assert.equal(restarted.root.agents.list().length, 0, 'cold restart with Bot capabilities woke 0 dormant Bots')
  assert.equal(restarted.root.sessions.list().length, 0, 'cold restart published 0 live Sessions')
})

test('real DSH SessionController: workspace/session-archived yields outside registry lock and disposes archived handle without re-emitting api-session/added', async (t) => {
  const { root, rt, seenPrompts } = await createRealDshHost(t, {
    idleUnloadMs: 10 * 60_000,
    sessionIdleSweepMs: 60_000,
  })
  await rt.load()

  const bot = await rt.createBot({ name: 'Disposable', role: 'Temp', model: 'pool-test/m1' })
  const sid = rt.chatOf(bot.id)
  await waitKickoffs(root, rt, seenPrompts, [sid])
  assert.ok(root.agents.get(sid) !== undefined, 'agent is live before archive')

  const events = []
  let agentStillLiveDuringArchiveCallback = false
  root.on('workspace/session-archived', ({ sessionId }) => {
    if (sessionId === sid) agentStillLiveDuringArchiveCallback = root.agents.get(sid) !== undefined
  })
  root.on('api-session/removed', (id) => { if (id === sid) events.push({ type: 'removed', id }) })
  root.on('api-session/added', (summary) => { if (summary?.sessionId === sid) events.push({ type: 'added', summary }) })

  await root.workspaceRegistry.archiveSession(sid, { stopActivity: true })
  assert.equal(agentStillLiveDuringArchiveCallback, true, 'archived disposal yields asynchronously outside workspace/session-archived callback')
  await settle(
    () => root.agents.get(sid) === undefined && root.sessions.get(sid) === undefined,
    3000,
    'archived session immediately unloaded from V8 memory',
  )
  assert.equal(rt.sessionPoolStats().owned, 0)
  const removedIdx = events.findIndex(e => e.type === 'removed')
  assert.ok(removedIdx >= 0, 'archived unload emitted api-session/removed')
  assert.deepEqual(events.slice(removedIdx), [{ type: 'removed', id: sid }], 'archived unload does NOT re-emit api-session/added after api-session/removed')
})

test('real DSH SessionController: active holds (running turn, lease, DSH job/subagent, UI follow) block eviction including forceIds unless allowFollowed, while dormant schedule allows it', async (t) => {
  const { root, rt, seenPrompts, holdGate, holdStarted, dshFallthrough } = await createRealDshHost(t, {
    idleUnloadMs: 60_000,
    sessionIdleSweepMs: 60_000,
    holdTurnFor: 'HOLD_ME',
  })
  await rt.load()

  const bot = await rt.createBot({ name: 'Busy', role: 'Runner', model: 'pool-test/m1' })
  const sid = rt.chatOf(bot.id)
  await waitKickoffs(root, rt, seenPrompts, [sid])

  // 1. Running turn blocks eviction.
  await sendUser(root, sid, 'HOLD_ME please')
  await holdStarted.promise
  assert.equal(root.agents.get(sid)?.status, 'running')
  const whileRunning = await rt.evictIdleSessions({ idleUnloadMs: 0 })
  assert.deepEqual(whileRunning.evicted, [], 'running turn must never be evicted')
  holdGate.resolve()
  await settle(() => root.agents.get(sid)?.status === 'idle', 4000, 'turn finished')

  // 2. Active lease blocks eviction.
  await rt.withSessionLease(sid, async () => {
    const whileLeased = await rt.evictIdleSessions({ idleUnloadMs: 0 })
    assert.deepEqual(whileLeased.evicted, [], 'leased session must never be evicted')
  })

  // 3. DSH `workspace/session-activity` with `kind: 'job'` blocks eviction.
  let syntheticActivity = [{ kind: 'job' }]
  const offActivity = root.on('workspace/session-activity', async ({ sessionId }, next) => {
    const rest = await next()
    return sessionId === sid ? [...syntheticActivity, ...rest] : rest
  })
  t.after(() => offActivity())
  const whileJob = await rt.evictIdleSessions({ idleUnloadMs: 0 })
  assert.deepEqual(whileJob.evicted, [], 'running DSH background job must block eviction')

  // 4. DSH `workspace/session-activity` with `kind: 'subagent'` blocks eviction.
  syntheticActivity = [{ kind: 'subagent' }]
  const whileSubagent = await rt.evictIdleSessions({ idleUnloadMs: 0 })
  assert.deepEqual(whileSubagent.evicted, [], 'running DSH subagent must block eviction')

  // 5. Active real UI `follow` stream blocks BOTH normal AND `forceIds` eviction
  // (unless `{ allowFollowed: true }`) so open client Session instances stay valid.
  syntheticActivity = [{ kind: 'schedule' }]
  const followAbort = new AbortController()
  const stream = root.sessionController.follow({ address: { kind: 'session', sessionId: sid }, activate: true }, followAbort.signal)
  const firstFrame = await stream.next()
  assert.equal(firstFrame.value?.type, 'snapshot')
  const whileFollowed = await rt.evictIdleSessions({ idleUnloadMs: 0 })
  assert.deepEqual(whileFollowed.evicted, [], 'actively viewed UI session stays warm')
  const forcedWhileFollowed = await rt.evictIdleSessions({ forceIds: [sid] })
  assert.deepEqual(forcedWhileFollowed.evicted, [], 'forceIds does not evict actively followed session without allowFollowed')

  // 6. Once UI switches away (follow aborts), dormant `kind: 'schedule'` DOES allow eviction!
  followAbort.abort()
  await stream.next().catch(() => {})
  const afterClose = await rt.evictIdleSessions({ idleUnloadMs: 0 })
  assert.deepEqual(afterClose.evicted, [sid], 'dormant schedule must not pin idle session after UI closes')
  assert.equal(root.agents.get(sid), undefined)

  // 7. Re-opening via real `follow({ activate: true })` triggers WebController.promote ->
  // `internalAgents.resolveObservedAgent` -> SessionPool (never unmanaged DSH activation)!
  const reopenAbort = new AbortController()
  const reopened = root.sessionController.follow({ address: { kind: 'session', sessionId: sid }, activate: true }, reopenAbort.signal)
  const reopenedFrame = await reopened.next()
  assert.equal(reopenedFrame.value?.type, 'snapshot')
  await settle(() => root.agents.get(sid) !== undefined && rt.sessionPoolStats().owned === 1, 3000, 'follow promoted through SessionPool')
  assert.equal(dshFallthrough.resolveObservedAgent, 0, 'follow promotion routed through SessionPool')
  reopenAbort.abort()
  await reopened.next().catch(() => {})

  // 8. Active group round in `rt.roomProgress` blocks eviction of room & member group Sessions.
  const peer = await rt.createBot({ name: 'GroupPeer', role: 'Helper', model: 'pool-test/m1' })
  await waitKickoffs(root, rt, seenPrompts, [rt.chatOf(peer.id)])
  const room = await rt.createRoom({ members: [bot.id, peer.id], name: 'ActiveRound' })
  const roomSid = rt.sessionOfRoom(room)
  await settle(() => root.agents.list().every(a => a.status === 'idle'), 4000, 'room idle')
  assert.ok(root.agents.get(roomSid) !== undefined, 'room session live')
  rt.roomProgress.set('round-hold-test', { roomId: room.id, slots: [] })
  try {
    const whileRound = await rt.evictIdleSessions({ forceIds: [roomSid] })
    assert.deepEqual(whileRound.evicted, [], 'active rt.roomProgress round must block room eviction')
  } finally {
    rt.roomProgress.delete('round-hold-test')
  }
  const afterRound = await rt.evictIdleSessions({ forceIds: [roomSid] })
  assert.deepEqual(afterRound.evicted, [roomSid], 'room session unloads once rt.roomProgress clears')

  // 9. Viewing an archived Session via `follow({ activate: true })` stays cold.
  await rt.evictIdleSessions({ idleUnloadMs: 0 })
  assert.equal(root.agents.list().length, 0, 'all idle Agents unloaded before archiving')
  await root.workspaceRegistry.archiveSession(sid, { stopActivity: true })
  const archivedAbort = new AbortController()
  const archivedStream = root.sessionController.follow({ address: { kind: 'session', sessionId: sid }, activate: true }, archivedAbort.signal)
  const archivedFrame = await archivedStream.next()
  assert.equal(archivedFrame.value?.type, 'snapshot')
  await delay(60)
  assert.equal(root.agents.list().length, 0, 'viewing an archived Session via follow never wakes an Agent')
  archivedAbort.abort()
  await archivedStream.next().catch(() => {})
})

test('real DSH SessionController: concurrent resolveAgent and delivery during handle.dispose() wait cleanly with 0 lost messages and 0 errors', async (t) => {
  const { root, rt, seenPrompts } = await createRealDshHost(t, {
    idleUnloadMs: 60_000,
    sessionIdleSweepMs: 60_000,
  })
  await rt.load()

  const sender = await rt.createBot({ name: 'Boss', role: 'Lead', model: 'pool-test/m1' })
  const bot = await rt.createBot({ name: 'Racer', role: 'Tester', model: 'pool-test/m1' })
  const sid = rt.chatOf(bot.id)
  await waitKickoffs(root, rt, seenPrompts, [rt.chatOf(sender.id), sid])

  // Fire disposal and concurrent resolveAgent + Bot-to-Bot deliver in the same event-loop turn.
  const eviction = rt.evictIdleSessions({ forceIds: [sid] })
  const [r1, r2] = await Promise.all([
    rt.resolveAgent(sid),
    rt.resolveAgent(sid),
    rt.deliver({ fromId: sender.id, fromName: sender.name, toId: bot.id, text: 'CONCURRENT_SURVIVOR', role: 'note' }),
    eviction,
  ])

  assert.equal(r1, r2, 'concurrent resolves coalesce to the same live Agent instance')
  await settle(
    () => promptHistory(seenPrompts).some(msgs => msgs.some(m => m.text.includes('CONCURRENT_SURVIVOR')))
      && root.agents.get(sid)?.status === 'idle',
    4000,
    'concurrent delivery executed after teardown without loss',
  )
  assert.ok(rt.sessionPoolStats().ownedIds.includes(sid), 'resumed Agent handle is owned by SessionPool')
})

test('real DSH SessionController: loaded feature packs actually re-mount after idle unload + resume and clear on permanent archive', async (t) => {
  const { root, rt, seenPrompts, activeSkills } = await createRealDshHost(t, {
    idleUnloadMs: 60_000,
    sessionIdleSweepMs: 60_000,
  })
  await rt.load()

  const bot = await rt.createBot({ name: 'Packer', role: 'Specialist', model: 'pool-test/m1' })
  const sid = rt.chatOf(bot.id)
  await waitKickoffs(root, rt, seenPrompts, [sid])

  await rt.capabilitySave({ name: 'docs-skill', kind: 'skill', description: 'Docs', content: 'UNIQUE_SKILL_SENTINEL_42' })
  await rt.capabilityEndpoint('bot-capability', { botId: bot.id, name: 'docs-skill', attached: true, mode: 'catalog' })
  const useResult = await rt.usePack(sid, 'docs-skill')
  assert.match(useResult, /docs-skill: ready/)
  assert.equal(rt.hasLoadedPacks(sid), true)
  assert.equal(activeSkills.get('docs-skill')?.[0]?.content, 'UNIQUE_SKILL_SENTINEL_42', 'skill mounted into skills service')

  // Idle unload disposes live Agent & unmounts skill while preserving loaded pack intent.
  const evicted = await rt.evictIdleSessions({ idleUnloadMs: 0 })
  assert.deepEqual(evicted.evicted, [sid])
  assert.equal(root.agents.get(sid), undefined)
  assert.equal(activeSkills.has('docs-skill'), false, 'skill registration cleanly disposed on idle unload')
  assert.equal(rt.hasLoadedPacks(sid), true, 'loaded pack intent survives idle unload')

  // Sending a user turn wakes the Bot and re-mounts the loaded pack onto the fresh Agent!
  await sendUser(root, sid, 'Apply loaded skill now')
  await settle(
    () => promptHistory(seenPrompts).some(msgs => msgs.some(m => m.text.includes('Apply loaded skill now')))
      && root.agents.get(sid)?.status === 'idle',
    4000,
    'post-resume turn completed',
  )
  assert.equal(rt.hasLoadedPacks(sid), true)
  assert.equal(activeSkills.get('docs-skill')?.[0]?.content, 'UNIQUE_SKILL_SENTINEL_42', 'loaded pack actually re-mounted onto resumed Agent')

  // Unload again, then permanently archive while cold -> pack state must be purged (no leak).
  await rt.evictIdleSessions({ idleUnloadMs: 0 })
  assert.equal(root.agents.get(sid), undefined)
  assert.equal(activeSkills.has('docs-skill'), false)
  await root.workspaceRegistry.archiveSession(sid, { stopActivity: true })
  await settle(() => rt.hasLoadedPacks(sid) === false, 2000, 'cold archive cleared pack state')
})

test('real DSH SessionController: in-place hot reload restores Cordis Proxy wrappers cleanly, preserves running turns and active follow holds, and adopts handles into replacement runtime', async (t) => {
  const { root, fiber, rt, mountPlugin, controllerTarget, seenPrompts, holdGate, holdStarted } = await createRealDshHost(t, {
    idleUnloadMs: 60_000,
    sessionIdleSweepMs: 60_000,
    holdTurnFor: 'SURVIVE_RELOAD',
  })
  await rt.load()

  const bot = await rt.createBot({ name: 'HotReload', role: 'Daemon', model: 'pool-test/m1' })
  const viewedBot = await rt.createBot({ name: 'ViewedReload', role: 'UI', model: 'pool-test/m1' })
  const sid = rt.chatOf(bot.id)
  const viewedSid = rt.chatOf(viewedBot.id)
  await waitKickoffs(root, rt, seenPrompts, [sid, viewedSid])

  // Open an active UI `follow` stream on `viewedSid` BEFORE hot reload.
  const preReloadFollowAbort = new AbortController()
  const preReloadStream = root.sessionController.follow({ address: { kind: 'session', sessionId: viewedSid }, activate: false }, preReloadFollowAbort.signal)
  const preFrame = await preReloadStream.next()
  assert.equal(preFrame.value?.type, 'snapshot')

  await sendUser(root, sid, 'SURVIVE_RELOAD')
  await holdStarted.promise
  assert.equal(root.agents.get(sid)?.status, 'running')

  // Verify wrappers were installed on the unwrapped SessionController target (NOT on the Proxy).
  assert.equal(Object.hasOwn(controllerTarget, 'prompt'), true, 'prompt wrapper installed on unwrapped controllerTarget')
  assert.equal(Object.hasOwn(controllerTarget, 'follow'), true, 'follow wrapper installed on unwrapped controllerTarget')
  assert.equal(Object.hasOwn(controllerTarget, 'fork'), true, 'fork wrapper installed on unwrapped controllerTarget')

  // Dispose ONLY the DS Bot plugin fiber (simulating in-place hot reload).
  await fiber.dispose()
  assert.equal(root.agents.get(sid)?.status, 'running', 'running Agent survived plugin hot reload')

  // Every wrapper installed by BOTH `session-pool.js` AND `turns.js` must be cleanly removed!
  for (const method of ['prompt', 'selectModel', 'updateQueue', 'rename', 'fork', 'follow']) {
    assert.equal(Object.hasOwn(controllerTarget, method), false, `controllerTarget.${method} own wrapper removed on teardown`)
    assert.equal(controllerTarget[method], SessionController.prototype[method], `controllerTarget.${method} restored to prototype`)
  }

  holdGate.resolve()
  await settle(() => root.agents.get(sid)?.status === 'idle', 4000, 'Agent completed turn cleanly after reload')

  // Mount a replacement DS Bot runtime on the same `root`: it must adopt BOTH surviving
  // handles AND preserve the pre-reload `activeFollowers` hold on `viewedSid`!
  const { fiber: fiber2, rt: rt2 } = await mountPlugin()
  await rt2.load()
  assert.ok(rt2.sessionPoolStats().ownedIds.includes(sid), 'replacement runtime adopted running handle across hot reload')
  assert.ok(rt2.sessionPoolStats().ownedIds.includes(viewedSid), 'replacement runtime adopted viewed handle across hot reload')
  assert.equal(rt2.sessionPoolStats().activeFollowers, 1, 'replacement runtime inherited pre-reload active follow count')

  const evictedFirst = await rt2.evictIdleSessions({ idleUnloadMs: 0 })
  assert.deepEqual(evictedFirst.evicted, [sid], 'replacement runtime unloads idle handle while keeping pre-reload followed chat warm')
  assert.ok(root.agents.get(viewedSid) !== undefined, 'pre-reload followed chat stayed live across reload')

  // Once the pre-reload follow stream closes, `rt2` sees activeFollowers drop to 0 and unloads it cleanly.
  preReloadFollowAbort.abort()
  await preReloadStream.next().catch(() => {})
  assert.equal(rt2.sessionPoolStats().activeFollowers, 0)
  const evictedSecond = await rt2.evictIdleSessions({ idleUnloadMs: 0 })
  assert.deepEqual(evictedSecond.evicted, [viewedSid], 'viewed handle unloads cleanly after pre-reload follow closes')
  assert.equal(root.agents.list().length, 0)

  // Disposing the second runtime also leaves zero leaked wrappers.
  await fiber2.dispose()
  for (const method of ['prompt', 'selectModel', 'updateQueue', 'rename', 'fork', 'follow']) {
    assert.equal(Object.hasOwn(controllerTarget, method), false, `controllerTarget.${method} clean after second teardown`)
  }
})

test('real DSH SessionController: idle unload restores cold SessionSummary via api-session/added, and internal fileUploads / Typert / fork / error propagation route through SessionPool', async (t) => {
  const { root, rt, seenPrompts, getFileUploadResolver, dshFallthrough } = await createRealDshHost(t, {
    idleUnloadMs: 60_000,
    sessionIdleSweepMs: 60_000,
  })
  await rt.load()

  const bot = await rt.createBot({ name: 'GatewayBot', role: 'Ops', model: 'pool-test/m1' })
  const sid = rt.chatOf(bot.id)
  await waitKickoffs(root, rt, seenPrompts, [sid])
  await sendUser(root, sid, 'Hello list summary')
  await settle(
    () => promptHistory(seenPrompts).some(msgs => msgs.some(m => m.text.includes('Hello list summary')))
      && root.agents.get(sid)?.status === 'idle',
    4000,
    'turn completed',
  )

  // Record api-session/removed & api-session/added emitted during non-archived idle unload.
  const events = []
  root.on('api-session/removed', (id) => { if (id === sid) events.push({ type: 'removed', id }) })
  root.on('api-session/added', (summary) => { if (summary?.sessionId === sid) events.push({ type: 'added', summary }) })

  const evicted = await rt.evictIdleSessions({ idleUnloadMs: 0 })
  assert.deepEqual(evicted.evicted, [sid])
  assert.equal(root.agents.get(sid), undefined)
  const removedIdx = events.findIndex(e => e.type === 'removed')
  assert.ok(removedIdx >= 0, 'idle unload emitted api-session/removed')
  const tail = events.slice(removedIdx)
  assert.equal(tail.length, 2, `expected removed then added cold summary, got ${JSON.stringify(tail)}`)
  assert.equal(tail[0].type, 'removed')
  assert.equal(tail[1].type, 'added')
  assert.equal(tail[1].summary.sessionId, sid)
  assert.equal(tail[1].summary.agentAvailable, false)
  assert.equal(tail[1].summary.running, false)
  assert.equal(tail[1].summary.blank, false)
  assert.equal(tail[1].summary.projections?.kind, 'sequenced')

  // 1. Internal `fileUploads` agent resolver (bound to `controller.agents.resolveAgent`) wakes via SessionPool.
  const uploadResolver = getFileUploadResolver()
  assert.equal(typeof uploadResolver, 'function', 'SessionController registered fileUploads agent resolver')
  const uploadAgent = await uploadResolver(sid)
  assert.equal(uploadAgent.id, sid)
  assert.equal(dshFallthrough.resolveAgent, 0, 'fileUploads woke via SessionPool, not raw ApiSessionAgentController')
  assert.ok(rt.sessionPoolStats().ownedIds.includes(sid))

  // 2. External `sessionController.resolveAgent(sid)` wakes via SessionPool.
  await rt.evictIdleSessions({ idleUnloadMs: 0 })
  assert.equal(root.agents.list().length, 0)
  const resolved = await root.sessionController.resolveAgent(sid)
  assert.equal(resolved.agent?.id, sid)
  assert.equal(dshFallthrough.resolveAgent, 0)
  assert.ok(rt.sessionPoolStats().ownedIds.includes(sid))

  // 3. UI/RPC `sessionController.fork({ sessionId: sid })` routes through SessionPool and owns the child handle.
  await rt.evictIdleSessions({ idleUnloadMs: 0 })
  const forked = await root.sessionController.fork({ sessionId: sid })
  assert.ok(forked.sessionId && forked.sessionId !== sid)
  assert.equal(dshFallthrough.fork, 0, 'sessionController.fork routed through SessionPool')
  assert.ok(rt.sessionPoolStats().ownedIds.includes(forked.sessionId), 'forked child owned by SessionPool')
  const evictedChild = await rt.evictIdleSessions({ idleUnloadMs: 0 })
  assert.deepEqual(evictedChild.evicted, [forked.sessionId], 'forked child unloads cleanly')

  // 3b. Fork attachSession failure throws RemoteError with sessionId & workspaceId details (for partial adoption).
  const ws = root.workspaceRegistry.list().find(w => w.sessionIds.includes(sid))
  assert.ok(ws, 'source session attached to workspace')
  const origAttach = ws.attachSession.bind(ws)
  ws.attachSession = async () => { throw new Error('workspace busy') }
  try {
    await assert.rejects(
      () => root.sessionController.fork({ sessionId: sid }),
      err => err instanceof RemoteError
        && err.code === 'session/workspace-attach-failed'
        && typeof err.details?.sessionId === 'string'
        && err.details?.workspaceId === ws.id,
      'fork attach failure preserves RemoteError code and sessionId/workspaceId details',
    )
  } finally {
    ws.attachSession = origAttach
  }

  // 4. Resume failure inside SessionPool propagates as RemoteError without falling back to raw activation.
  const origResume = root.agents.resume.bind(root.agents)
  root.agents.resume = async () => { throw new Error('disk temporarily unavailable') }
  try {
    await assert.rejects(
      () => sendUser(root, sid, 'Should fail cleanly'),
      err => /disk temporarily unavailable/.test(err?.message ?? ''),
      'prompt surfaces SessionPool resume failure instead of falling through',
    )
    assert.equal(dshFallthrough.resolveAgent, 0, 'failed resume never fell back to raw ApiSessionAgentController')
  } finally {
    root.agents.resume = origResume
  }
})

test('real DSH SessionController: flush failure aborts unload safely, isCheckingContext holds eviction, idle activity sweep does not trigger keepCurrent, and learning preserves noted across idle unload', async (t) => {
  const { root, rt, seenPrompts } = await createRealDshHost(t, {
    idleUnloadMs: 60_000,
    sessionIdleSweepMs: 60_000,
  })
  await rt.load()

  const bot = await rt.createBot({ name: 'SafeFlush', role: 'Guardian', model: 'pool-test/m1' })
  const sid = rt.chatOf(bot.id)
  await waitKickoffs(root, rt, seenPrompts, [sid])

  // 1. P1-1: If `sessions.flush` rejects OR returns `false`, idle unload MUST abort and keep the Agent live & owned.
  const origFlush = root.sessions.flush.bind(root.sessions)
  root.sessions.flush = async () => { throw new Error('ENOSPC simulated') }
  try {
    const failedEvict = await rt.evictIdleSessions({ idleUnloadMs: 0 })
    assert.deepEqual(failedEvict.evicted, [], 'flush failure aborts idle unload')
    assert.ok(root.agents.get(sid) !== undefined, 'Agent remains live after flush failure')
    assert.ok(rt.sessionPoolStats().ownedIds.includes(sid), 'handle remains owned after flush failure')
    root.sessions.flush = async () => false
    const unconfirmedEvict = await rt.evictIdleSessions({ idleUnloadMs: 0 })
    assert.deepEqual(unconfirmedEvict.evicted, [], 'flush() === false aborts idle unload')
    assert.ok(root.agents.get(sid) !== undefined, 'Agent remains live after unconfirmed flush')
    assert.ok(rt.sessionPoolStats().ownedIds.includes(sid), 'handle remains owned after unconfirmed flush')
  } finally {
    root.sessions.flush = origFlush
  }

  // 2. P1-3: `rt.isCheckingContext` returning true blocks eviction.
  const origChecking = rt.isCheckingContext
  assert.equal(typeof origChecking, 'function', 'parts.js exports rt.isCheckingContext')
  rt.isCheckingContext = id => id === sid
  try {
    const whileChecking = await rt.evictIdleSessions({ idleUnloadMs: 0 })
    assert.deepEqual(whileChecking.evicted, [], 'active context check / condensation blocks eviction')
  } finally {
    rt.isCheckingContext = origChecking
  }

  // 3. P1-4: SessionPool's `hasBlockingHostActivity` sets `rt.isCheckingIdleActivity(sid)` so
  // `parts.js`'s `keepCurrent` handler never unarchives sessions during idle sweeps.
  let observedCheckingFlag = false
  const offCheck = root.on('workspace/session-activity', async ({ sessionId }, next) => {
    if (sessionId === sid && rt.isCheckingIdleActivity(sessionId)) observedCheckingFlag = true
    return next()
  })
  t.after(() => offCheck())
  let unarchiveCalls = 0
  const origUnarchive = root.workspaceRegistry.unarchiveSession.bind(root.workspaceRegistry)
  root.workspaceRegistry.unarchiveSession = async (...args) => {
    unarchiveCalls += 1
    return origUnarchive(...args)
  }

  // 4. P2-2: Verify `rt.isIdleUnloading(sid)` is true inside `agent/disposed` during idle unload
  // (so learning/capabilities preserve session intent) and false during permanent archive.
  let idleFlagDuringIdleDispose = false
  let idleFlagDuringArchiveDispose = true
  root.on('agent/disposed', ({ agent }) => {
    if (agent?.id === sid) {
      if (rt.isIdleUnloading(sid)) idleFlagDuringIdleDispose = true
      else idleFlagDuringArchiveDispose = false
    }
  })

  const evicted = await rt.evictIdleSessions({ idleUnloadMs: 0 })
  assert.deepEqual(evicted.evicted, [sid])
  assert.equal(observedCheckingFlag, true, 'isCheckingIdleActivity flag set during idle activity sweep')
  assert.equal(unarchiveCalls, 0, 'idle sweep never triggers parts.js keepCurrent unarchive')
  assert.equal(idleFlagDuringIdleDispose, true, 'isIdleUnloading is true during agent/disposed for idle unload')

  // Resume then permanently archive -> isIdleUnloading must be false inside agent/disposed.
  await rt.resolveAgent(sid)
  await root.workspaceRegistry.archiveSession(sid, { stopActivity: true })
  await settle(() => root.agents.get(sid) === undefined, 3000, 'archived agent disposed')
  assert.equal(idleFlagDuringArchiveDispose, false, 'isIdleUnloading is false during agent/disposed for permanent archive')
})

test('real DSH SessionController: concurrent rt.save() / syncScopedTools during idle unload or after Agent disposal never throws INACTIVE_EFFECT', async (t) => {
  const { root, rt, seenPrompts } = await createRealDshHost(t, {
    idleUnloadMs: 60_000,
    sessionIdleSweepMs: 60_000,
  })
  await rt.load()

  const bot = await rt.createBot({ name: 'DisposeRace', role: 'Tester', model: 'pool-test/m1' })
  const sid = rt.chatOf(bot.id)
  await waitKickoffs(root, rt, seenPrompts, [sid])
  const live = root.agents.get(sid)
  assert.ok(live !== undefined, 'agent is live before unload')

  // Hold teardown inside `awaitSessionRelease` so `rt.save()` -> `syncScopedTools()`
  // runs after `releaseSession()` unscoped the Agent while it is still tearing down.
  const releaseGate = Promise.withResolvers()
  const releaseEntered = Promise.withResolvers()
  const origAwaitRelease = rt.awaitSessionRelease
  rt.awaitSessionRelease = async (id) => {
    if (id === sid) {
      releaseEntered.resolve()
      await releaseGate.promise
    }
    return origAwaitRelease?.(id)
  }

  const evictPromise = rt.evictIdleSessions({ idleUnloadMs: 0 })
  try {
    await releaseEntered.promise
    assert.equal(rt.isSessionDisposing(sid), true, 'session is marked disposing during release')
    // Must neither throw nor re-attach scoped tools/shell shadows onto the disposing Agent.
    await rt.save()
    rt.syncScopedTools?.()
    assert.deepEqual(rt.shadowShells?.(live), [], 'shadowShells skips Agent mid-teardown')
  } finally {
    rt.awaitSessionRelease = origAwaitRelease
    releaseGate.resolve()
  }

  const evicted = await evictPromise
  assert.deepEqual(evicted.evicted, [sid])
  assert.equal(root.agents.get(sid), undefined, 'agent disposed')

  // Even calling hideBotUnusedTools / shadowShells / rt.save directly against the
  // now-inactive Agent reference must never throw Cordis INACTIVE_EFFECT.
  assert.doesNotThrow(() => rt.hideBotUnusedTools?.(live))
  assert.deepEqual(rt.shadowShells?.(live), [])
  await rt.save()
  const nextBot = await rt.createBot({ name: 'AfterDispose', role: 'Helper', model: 'pool-test/m1' })
  await waitKickoffs(root, rt, seenPrompts, [rt.chatOf(nextBot.id)])
})

test('real DSH SessionController: historical fork derives initial model route from the forked seed prefix, matching post-restart behavior (#3109)', async (t) => {
  const routedProviders = new Map()
  const trackRequests = (root) => {
    root.on('session/event', (session, ev) => {
      if (ev?.type !== 'request/header' || typeof session?.id !== 'string') return
      const provider = ev.data?.header?.config?.provider
      const list = routedProviders.get(session.id) ?? []
      list.push(provider)
      routedProviders.set(session.id, list)
    })
  }

  const host1 = await createRealDshHost(t, {
    idleUnloadMs: 60_000,
    extraProviders: ['pool-alt'],
  })
  trackRequests(host1.root)
  await host1.rt.load()
  // Create a plain managed session (no pre-turn model/selection event) and run its first turn
  // on default provider A (`pool-test`), so the first `turn/start` prefix has neither
  // `model/selection` nor `request/header`.
  const created = await host1.rt.createManagedSession({ cwd: host1.teamDir })
  const sourceSid = created.sessionId
  await sendUser(host1.root, sourceSid, 'first turn on default')
  await settle(
    () => (routedProviders.get(sourceSid) ?? []).includes('pool-test')
      && host1.root.agents.get(sourceSid)?.status === 'idle',
    10_000,
    () => `source first turn on pool-test did not settle: ${JSON.stringify(routedProviders.get(sourceSid))}`,
  )

  // Switch the source session to provider B (`pool-alt`) and complete a turn there,
  // while keeping the host's profile default model on provider A (`pool-test`).
  await host1.root.sessionController.selectModel({ sessionId: sourceSid, provider: 'pool-alt', model: 'm1' })
  await host1.root.agentDefaultModel.saveSelection({ provider: 'pool-test', model: 'm1' })
  await sendUser(host1.root, sourceSid, 'turn on alt')
  await settle(
    () => (routedProviders.get(sourceSid) ?? []).includes('pool-alt')
      && host1.root.agents.get(sourceSid)?.status === 'idle',
    10_000,
    () => `source turn on pool-alt did not settle: ${JSON.stringify(routedProviders.get(sourceSid))}`,
  )

  const observedBeforeBack = await host1.root.sessionQuery.observeSession(sourceSid)
  const firstTurnStart = observedBeforeBack.events.find(ev => ev.type === 'turn/start')
  const altTurnEnd = observedBeforeBack.events.findLast(ev => ev.type === 'turn/end')
  assert.ok(firstTurnStart !== undefined, 'source must contain an initial turn/start')
  assert.ok(altTurnEnd !== undefined, 'source must contain a completed turn on pool-alt')
  const earlyPrefix = observedBeforeBack.events.slice(0, firstTurnStart.seq + 1)
  assert.equal(
    earlyPrefix.some(ev => ev.type === 'model/selection' || ev.type === 'request/header'),
    false,
    'fixture check: early cut must have no recorded model/selection or request/header',
  )
  observedBeforeBack[Symbol.dispose]?.()

  // 1) While the source tail is currently on provider B (`pool-alt`), fork at the early
  // `turn/start` cut and immediately send: must route to default provider A (`pool-test`),
  // never leaking the later `pool-alt` selection from the source tail.
  const forkEarlyImmediate = await host1.rt.forkManagedSession({ sessionId: sourceSid, atSeq: firstTurnStart.seq })
  await sendUser(host1.root, forkEarlyImmediate.sessionId, 'first send on early fork')
  await settle(
    () => (routedProviders.get(forkEarlyImmediate.sessionId)?.length ?? 0) >= 1
      && host1.root.agents.get(forkEarlyImmediate.sessionId)?.status === 'idle',
    10_000,
    'early immediate fork did not stream',
  )
  assert.equal(
    routedProviders.get(forkEarlyImmediate.sessionId)[0],
    'pool-test',
    'early fork without seed model record must route to default provider A',
  )

  // 2) Fork at the same early cut before host restart (sent only after restart below).
  const forkEarlyRestart = await host1.rt.forkManagedSession({ sessionId: sourceSid, atSeq: firstTurnStart.seq })

  // 3) Switch the source tail back to provider A (`pool-test`), then fork at the historical
  // `pool-alt` turn/end: the fork must honor the seeded `pool-alt` selection, not the later tail.
  await host1.root.sessionController.selectModel({ sessionId: sourceSid, provider: 'pool-test', model: 'm1' })
  await sendUser(host1.root, sourceSid, 'back to default')
  await settle(
    () => (routedProviders.get(sourceSid) ?? []).at(-1) === 'pool-test'
      && host1.root.agents.get(sourceSid)?.status === 'idle',
    10_000,
    'source return turn on pool-test did not settle',
  )
  const forkMidAlt = await host1.rt.forkManagedSession({ sessionId: sourceSid, atSeq: altTurnEnd.seq })
  await sendUser(host1.root, forkMidAlt.sessionId, 'first send on alt fork')
  await settle(
    () => (routedProviders.get(forkMidAlt.sessionId)?.length ?? 0) >= 1
      && host1.root.agents.get(forkMidAlt.sessionId)?.status === 'idle',
    10_000,
    'mid-alt fork did not stream',
  )
  assert.equal(
    routedProviders.get(forkMidAlt.sessionId)[0],
    'pool-alt',
    'historical fork at pool-alt cut must route to pool-alt from its seed',
  )

  await host1.root.fiber.dispose()

  const host2 = await createRealDshHost(t, {
    idleUnloadMs: 60_000,
    extraProviders: ['pool-alt'],
    existingHome: host1.home,
    existingRootDir: host1.baseDir,
  })
  trackRequests(host2.root)
  await host2.rt.load()
  await sendUser(host2.root, forkEarlyRestart.sessionId, 'first send after restart')
  await settle(
    () => (routedProviders.get(forkEarlyRestart.sessionId)?.length ?? 0) >= 1
      && host2.root.agents.get(forkEarlyRestart.sessionId)?.status === 'idle',
    10_000,
    'restarted early fork did not stream',
  )
  assert.equal(
    routedProviders.get(forkEarlyRestart.sessionId)[0],
    'pool-test',
    'early fork resumed after restart must also route to default provider A',
  )
})
