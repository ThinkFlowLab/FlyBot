import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { after, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Context, symbols } from '@deepseek-ai/cordis'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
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
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import { createRuntime } from '../index.js'
import { SOURCE_KIND } from '../src/host/constants.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'

const SessionPersistence = typeof Jsonl.apply === 'function' ? Jsonl : Jsonl.default

const tempDirs = []
after(() => {
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }) } catch {}
  }
})

const SETTLE_MS = 15_000
const KICKOFF_WAIT_MS = 25_000

const settle = async (check, ms = SETTLE_MS, label = 'condition not reached') => {
  const until = Date.now() + ms
  while (!check() && Date.now() < until) await delay(15)
  assert.ok(check(), typeof label === 'function' ? label() : label)
}

const excludeHomeLock = (filePath) => {
  const name = basename(filePath)
  return name !== 'state.lock' && !name.startsWith('state.lock.')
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
  workingDirectory = false,
  beforeMount,
  afterRuntime,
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
    stat: async path => {
      try {
        const info = statSync(path)
        return { type: info.isDirectory() ? 'directory' : 'file' }
      } catch {
        return undefined
      }
    },
  })
  if (workingDirectory) await root.plugin(WorkingDirectory)
  await root.plugin(SessionController)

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
  await beforeMount?.(root)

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
        afterRuntime?.(mountedRt)
      },
    }
    const mountedFiber = root.plugin(plugin)
    await settle(() => mountedRt !== undefined, SETTLE_MS, 'runtime created')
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
  // Real JSONL persistence + state.json fsyncs inside applyModel/deliver can stretch past 5s
  // under Windows CI multi-shard disk contention; give both the kickoff turns and the
  // post-enqueue sessions.flush() lease release a Windows-safe window.
  await settle(
    () => sessionIds.every(id => completedTurns?.has(id) === true)
      && sessionIds.every(id => (root.agents.get(id)?.status ?? 'idle') === 'idle'),
    KICKOFF_WAIT_MS,
    () => `${label}: completed=${JSON.stringify([...(completedTurns ?? [])])} expected=${JSON.stringify(sessionIds)} statuses=${JSON.stringify(sessionIds.map(id => root.agents.get(id)?.status))} activeLeaseIds=${JSON.stringify(rt.sessionPoolStats().activeLeaseIds)}`,
  )
  // The leases are held across `deliver()`'s post-enqueue `ctx.sessions.flush(agent.session)`
  // so idle eviction cannot tear down the session mid-flush; on Windows NTFS contention the
  // JSONL drain can outlast the in-memory mock LLM turn by several seconds.
  await settle(
    () => {
      const held = rt.sessionPoolStats().activeLeaseIds ?? []
      return sessionIds.every(id => !held.includes(id))
    },
    KICKOFF_WAIT_MS,
    () => `${label}: leases still held for ${JSON.stringify((rt.sessionPoolStats().activeLeaseIds ?? []).filter(id => sessionIds.includes(id)))} of ${JSON.stringify(sessionIds)}; whole host holds ${JSON.stringify(rt.sessionPoolStats().activeLeaseIds)}`,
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
    SETTLE_MS,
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
    SETTLE_MS,
    'all turns idle and owned',
  )
  assert.equal(rt.sessionPoolStats().owned, root.agents.list().length, 'every live agent is owned by SessionPool')

  // Wait for automatic idle unload sweep to reclaim ALL dormant Agents and Sessions.
  await settle(
    () => root.agents.list().length === 0 && root.sessions.list().length === 0,
    SETTLE_MS,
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
    SETTLE_MS,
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
  await settle(() => root.agents.list().length === 0, SETTLE_MS, 'resumed Bot unloaded again after idle')
})

test('real DSH SessionController: cold reads (boot catchUp, capabilities, chatPage, roomChat, readSessionHeader/Seq/Folder/Inbox, stopChat) wake 0 Agents', async (t) => {
  const { root, rt, baseDir, home, seenPrompts } = await createRealDshHost(t, {
    idleUnloadMs: 60_000,
    sessionIdleSweepMs: 60_000,
    workingDirectory: true,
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
    SETTLE_MS,
    'turn completed',
  )
  const room = await rt.createRoom({ members: [bot.id, peer.id], name: 'Review' })
  await settle(() => root.agents.list().every(a => a.status === 'idle'), SETTLE_MS, 'all idle')

  const movedDir = join(baseDir, 'moved-project')
  mkdirSync(movedDir, { recursive: true })
  const live = root.agents.get(sid)
  assert.ok(live, 'the Bot Session is live before eviction')
  live.session.append('working-directory/change', { cwd: movedDir })
  assert.equal(await rt.readSessionFolder(sid), movedDir, 'the live Session reads the moving workingDirectory projection')

  // Unload all Agents to cold disk state.
  await rt.evictIdleSessions({ idleUnloadMs: 0 })
  assert.equal(root.agents.list().length, 0)
  assert.equal(root.sessions.list().length, 0)

  // Exercise every cold-read & live-only path — NONE may wake any Agent!
  const header = await rt.readSessionHeader(sid)
  assert.equal(header?.id, sid)
  assert.ok(header?.cwd)
  assert.notEqual(header?.cwd, movedDir, 'the immutable header keeps the original cwd')

  const seq = await rt.readSessionSeq(sid)
  assert.ok(typeof seq === 'number' && seq > 1, `expected cold seq > 1, got ${seq}`)

  const folder = await rt.readSessionFolder(sid)
  assert.equal(folder, movedDir, 'the cold prepared Session replays the workingDirectory projection without waking the Agent')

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
    SETTLE_MS,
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
  await settle(() => root.agents.get(sid)?.status === 'idle', SETTLE_MS, 'turn finished')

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
  await settle(() => root.agents.get(sid) !== undefined && rt.sessionPoolStats().owned === 1, SETTLE_MS, 'follow promoted through SessionPool')
  assert.equal(dshFallthrough.resolveObservedAgent, 0, 'follow promotion routed through SessionPool')
  reopenAbort.abort()
  await reopened.next().catch(() => {})

  // 8. Active group round in `rt.roomProgress` blocks eviction of room & member group Sessions.
  const peer = await rt.createBot({ name: 'GroupPeer', role: 'Helper', model: 'pool-test/m1' })
  await waitKickoffs(root, rt, seenPrompts, [rt.chatOf(peer.id)])
  const room = await rt.createRoom({ members: [bot.id, peer.id], name: 'ActiveRound' })
  const roomSid = rt.sessionOfRoom(room)
  await settle(() => root.agents.list().every(a => a.status === 'idle'), SETTLE_MS, 'room idle')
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
    SETTLE_MS,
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
    SETTLE_MS,
    'post-resume turn completed',
  )
  assert.equal(rt.hasLoadedPacks(sid), true)
  assert.equal(activeSkills.get('docs-skill')?.[0]?.content, 'UNIQUE_SKILL_SENTINEL_42', 'loaded pack actually re-mounted onto resumed Agent')

  // Unload again, then permanently archive while cold -> pack state must be purged (no leak).
  await rt.evictIdleSessions({ idleUnloadMs: 0 })
  assert.equal(root.agents.get(sid), undefined)
  assert.equal(activeSkills.has('docs-skill'), false)
  await root.workspaceRegistry.archiveSession(sid, { stopActivity: true })
  await settle(() => rt.hasLoadedPacks(sid) === false, SETTLE_MS, 'cold archive cleared pack state')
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
  await settle(() => root.agents.get(sid)?.status === 'idle', SETTLE_MS, 'Agent completed turn cleanly after reload')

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
    SETTLE_MS,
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

  // 5. A bounded cold resume cancels the shared single-flight instead of letting one
  // hung activation pin every later wake-up for the same Session.
  let resumeCalls = 0
  root.agents.resume = async (options) => {
    resumeCalls += 1
    if (resumeCalls > 1) return origResume(options)
    return new Promise((resolve, reject) => {
      if (options?.signal?.aborted) {
        reject(options.signal.reason)
        return
      }
      options?.signal?.addEventListener('abort', () => reject(options.signal.reason), { once: true })
    })
  }
  try {
    await assert.rejects(
      () => rt.resolveAgent(sid, { activationTimeoutMs: 1000, activationCancelTimeoutMs: 30 }),
      err => err?.code === 'session/activation-timeout' && /did not finish within 30ms/.test(err?.message ?? ''),
      'bounded cold resume must time out explicitly',
    )
    const recovered = await rt.resolveAgent(sid, { activationTimeoutMs: 1000, activationCancelTimeoutMs: 1000 })
    assert.ok(recovered, 'a later retry starts a fresh activation instead of rejoining the hung one')
    assert.equal(resumeCalls, 2, 'the timed-out single-flight did not pin the retry')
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
  await settle(() => root.agents.get(sid) === undefined, SETTLE_MS, 'archived agent disposed')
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


test('real DSH SessionController: cancelled cold activation is not handed out before rollback, and dispose clears hard-cancel timers', async (t) => {
  const { root, fiber, rt, teamDir } = await createRealDshHost(t, {
    idleUnloadMs: 60_000,
    sessionIdleSweepMs: 60_000,
  })
  await rt.load()
  const { sessionId: sid } = await rt.createManagedSession({ cwd: teamDir })
  await rt.evictIdleSessions({ idleUnloadMs: 0 })
  assert.equal(root.agents.get(sid), undefined)

  const gate = Promise.withResolvers()
  const entered = Promise.withResolvers()
  let temporary
  const offCreated = root.on('agent/created', async ({ agent }) => {
    if (agent?.id !== sid || temporary !== undefined) return
    temporary = agent
    entered.resolve()
    await gate.promise
  })
  t.after(() => offCreated())

  const first = rt.resolveAgent(sid, { activationTimeoutMs: 2500, activationCancelTimeoutMs: 1500 })
  const firstRejection = assert.rejects(first, err => err?.code === 'session/activation-timeout')
  await entered.promise
  assert.equal(root.agents.get(sid), temporary, 'DSH exposes the pre-announce registry entry during creation')
  await firstRejection

  await assert.rejects(
    rt.resolveAgent(sid, { activationTimeoutMs: 500, activationCancelTimeoutMs: 1500 }),
    err => err?.code === 'session/activation-stuck',
    'a retry must fail boundedly instead of adopting the cancelling temporary Agent',
  )
  await assert.rejects(
    rt.resolveAgent(sid, { activationTimeoutMs: 500, activationCancelTimeoutMs: 1500 }),
    err => err?.code === 'session/activation-stuck',
    'the stuck Session stays isolated instead of repeatedly waiting or fast-pathing the temporary Agent',
  )
  assert.equal(root.agents.get(sid), temporary, 'temporary Agent is still rolling back while the created listener is held')

  gate.resolve()
  await settle(() => root.agents.get(sid) === undefined, 3000, 'cancelled temporary Agent unregisters')
  const recovered = await rt.resolveAgent(sid, { activationTimeoutMs: 1000, activationCancelTimeoutMs: 1000 })
  assert.ok(recovered)
  assert.notEqual(recovered, temporary, 'post-rollback activation is a fresh ready Agent')

  // P2: disposing the plugin fiber clears a not-yet-fired hard-cancel timer. The old
  // activation is left to the owning DSH lifecycle instead of being aborted afterwards.
  await rt.evictIdleSessions({ idleUnloadMs: 0 })
  const origResume = root.agents.resume.bind(root.agents)
  const orphanedResume = Promise.withResolvers()
  orphanedResume.promise.catch(() => {})
  let abortObserved = false
  root.agents.resume = async (options) => {
    options?.signal?.addEventListener('abort', () => { abortObserved = true }, { once: true })
    return orphanedResume.promise
  }
  try {
    const pending = rt.resolveAgent(sid, { activationTimeoutMs: 100, activationCancelTimeoutMs: 30 })
    pending.catch(() => {})
    await delay(0)
    await fiber.dispose()
    await delay(60)
    assert.equal(abortObserved, false, 'dispose prevents a stale hard-cancel timer from firing')
    orphanedResume.reject(new Error('test cleanup'))
    await delay(0)
  } finally {
    root.agents.resume = origResume
  }
})

test('real DSH SessionController: hot reload re-arms an inherited hard-cancel timer and unwedges activation', async (t) => {
  const { root, fiber, rt, mountPlugin, teamDir } = await createRealDshHost(t, {
    idleUnloadMs: 60_000,
    sessionIdleSweepMs: 60_000,
  })
  await rt.load()
  const { sessionId: sid } = await rt.createManagedSession({ cwd: teamDir })
  await rt.evictIdleSessions({ idleUnloadMs: 0 })
  assert.equal(root.agents.get(sid), undefined)

  const origResume = root.agents.resume.bind(root.agents)
  const entered = Promise.withResolvers()
  let abortObserved = false
  let rejectResume
  root.agents.resume = async (options) => {
    entered.resolve()
    return new Promise((_, reject) => {
      rejectResume = reject
      options?.signal?.addEventListener('abort', () => {
        abortObserved = true
        reject(options.signal.reason)
      }, { once: true })
    })
  }
  try {
    const first = rt.resolveAgent(sid, { activationTimeoutMs: 1000, activationCancelTimeoutMs: 140 })
    first.catch(() => {})
    await entered.promise
    await fiber.dispose()

    const { fiber: fiber2, rt: rt2 } = await mountPlugin()
    const second = rt2.resolveAgent(sid, { activationTimeoutMs: 1000, activationCancelTimeoutMs: 140 })
    await assert.rejects(second, err => err?.code === 'session/activation-timeout')
    assert.equal(abortObserved, true, 'replacement runtime re-armed the inherited hard-cancel timer')
    await assert.rejects(first, err => err?.code === 'session/activation-timeout')
    await fiber2.dispose()
  } finally {
    rejectResume?.(new Error('test cleanup'))
    root.agents.resume = origResume
  }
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

test('real DSH SessionController: pre-write cold activation cancellation lets a retry start while the stale observation is still hung', async (t) => {
  const { root, rt, teamDir } = await createRealDshHost(t, {
    idleUnloadMs: 60_000,
    sessionIdleSweepMs: 60_000,
  })
  await rt.load()
  const { sessionId: sid } = await rt.createManagedSession({ cwd: teamDir })
  await rt.evictIdleSessions({ idleUnloadMs: 0 })
  assert.equal(root.agents.get(sid), undefined)

  const gate = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const originalObserve = root.sessionQuery.observeSession
  let observations = 0
  root.sessionQuery.observeSession = async function (sessionId, ...rest) {
    if (sessionId === sid) {
      observations += 1
      if (observations === 1) {
        entered.resolve()
        await gate.promise
      }
    }
    return originalObserve.call(this, sessionId, ...rest)
  }
  t.after(() => { if (root.sessionQuery) root.sessionQuery.observeSession = originalObserve })

  const first = rt.resolveAgent(sid, { activationTimeoutMs: 140, activationCancelTimeoutMs: 40 })
  const firstRejection = assert.rejects(first, err => err?.code === 'session/activation-timeout')
  let joinedOutcome
  const joinedBeforeCancel = rt.resolveAgent(sid).then(
    () => { joinedOutcome = 'resolved' },
    error => { joinedOutcome = error.code },
  )
  await entered.promise
  await firstRejection
  await settle(() => joinedOutcome === 'session/activation-timeout', 500, 'pre-write cancellation settles a joined unbudgeted caller')
  await joinedBeforeCancel

  const recovered = await rt.resolveAgent(sid, { activationTimeoutMs: 1000, activationCancelTimeoutMs: 1000 })
  assert.ok(recovered, 'retry resumes immediately instead of waiting for the abandoned pre-write observation')
  assert.ok(observations >= 2, 'retry issued its own cold observation')
  gate.resolve()
})

test('real DSH SessionController: hot reload inherits unready activation ownership and never hands out the temporary Agent', async (t) => {
  const { root, fiber, rt, mountPlugin, teamDir } = await createRealDshHost(t, {
    idleUnloadMs: 60_000,
    sessionIdleSweepMs: 60_000,
  })
  await rt.load()
  const { sessionId: sid } = await rt.createManagedSession({ cwd: teamDir })
  await rt.evictIdleSessions({ idleUnloadMs: 0 })
  assert.equal(root.agents.get(sid), undefined)

  const gate = Promise.withResolvers()
  const entered = Promise.withResolvers()
  let temporary
  const offCreated = root.on('agent/created', async ({ agent }) => {
    if (agent?.id !== sid || temporary !== undefined) return
    temporary = agent
    entered.resolve()
    await gate.promise
    throw new Error('simulated creation listener failure')
  })
  t.after(() => offCreated())

  const first = rt.resolveAgent(sid, { activationTimeoutMs: 2000, activationCancelTimeoutMs: 2000 })
  const firstRejection = assert.rejects(first)
  await entered.promise
  assert.equal(root.agents.get(sid), temporary, 'DSH exposes the pre-announce registry entry during creation')

  await fiber.dispose()
  const { rt: rt2 } = await mountPlugin()
  const second = rt2.resolveAgent(sid, { activationTimeoutMs: 500, activationCancelTimeoutMs: 500 })
  const early = await Promise.race([
    second.then(() => 'resolved', () => 'rejected'),
    delay(40).then(() => 'pending'),
  ])
  assert.equal(early, 'pending', 'replacement runtime must join/isolate activation instead of fast-pathing the temporary Agent')

  gate.resolve()
  await firstRejection
  await assert.rejects(second)
  await settle(() => root.agents.get(sid) === undefined, 3000, 'failed temporary Agent rolls back')
  const recovered = await rt2.resolveAgent(sid, { activationTimeoutMs: 1000, activationCancelTimeoutMs: 1000 })
  assert.ok(recovered)
  assert.notEqual(recovered, temporary, 'post-rollback activation is a fresh ready Agent')
})

test('real DSH SessionController: a caller joined before hard cancellation exits with activation-stuck while the temporary Agent stays isolated', async (t) => {
  const { root, rt, teamDir } = await createRealDshHost(t, {
    idleUnloadMs: 60_000,
    sessionIdleSweepMs: 60_000,
  })
  await rt.load()
  const { sessionId: sid } = await rt.createManagedSession({ cwd: teamDir })
  await rt.evictIdleSessions({ idleUnloadMs: 0 })
  assert.equal(root.agents.get(sid), undefined)

  const gate = Promise.withResolvers()
  const entered = Promise.withResolvers()
  let temporary
  let abortObserved = false
  const offCreated = root.on('agent/created', async ({ agent, signal }) => {
    if (agent?.id !== sid || temporary !== undefined) return
    temporary = agent
    entered.resolve()
    signal?.addEventListener('abort', () => { abortObserved = true }, { once: true })
    await gate.promise
  })
  t.after(() => offCreated())

  const first = assert.rejects(
    rt.resolveAgent(sid, { activationTimeoutMs: 1800, activationCancelTimeoutMs: 500 }),
    err => err?.code === 'session/activation-timeout',
  )
  await entered.promise
  let joinedOutcome
  const joinedBeforeCancel = rt.resolveAgent(sid).then(
    () => { joinedOutcome = 'resolved' },
    error => { joinedOutcome = error.code },
  )
  await settle(() => abortObserved, 1200, 'hard cancellation reached the created listener')
  await first
  await settle(() => joinedOutcome === 'session/activation-stuck', 7000, 'joined unbudgeted caller exits boundedly with activation-stuck')
  await joinedBeforeCancel
  assert.equal(root.agents.get(sid), temporary, 'physical temporary Agent remains isolated while its created listener is held')

  gate.resolve()
  await settle(() => root.agents.get(sid) === undefined, 3000, 'cancelled temporary Agent unregisters')
  const recovered = await rt.resolveAgent(sid, { activationTimeoutMs: 1000, activationCancelTimeoutMs: 1000 })
  assert.ok(recovered)
  assert.notEqual(recovered, temporary, 'post-rollback activation is a fresh ready Agent')
})

test('real DSH cold snapshot: an unreadable earlier part never causes a second delivery key', { timeout: 45_000 }, async (t) => {
  const host = await createRealDshHost(t, {})
  const { root, rt, teamDir, baseDir, home } = host
  await rt.adoptLiveWork()
  const bot = await rt.createBot({ name: 'EarlierPart', role: 'Tester', model: 'pool-test/m1' })
  const sid = rt.chatOf(bot.id)
  await settle(() => root.agents.get(sid)?.status === 'idle' && root.agents.get(sid)?.session.snapshotEvents().some(e => e.type === 'turn/end'), KICKOFF_WAIT_MS, 'bot kickoff settled')
  const { sessionId: oldSid } = await rt.createManagedSession({ cwd: teamDir })
  rt.state.switching[oldSid] = { botId: bot.id, next: sid }
  await rt.save()

  const db = rt.coordDb
  const workId = 'parked-earlier-part-r5'
  const key = 'parked-earlier-part-key-r5'
  const text = 'Unique request in previous part round five'
  db.createWork({ kind: 'task', originKind: 'bot', workId, botId: bot.id, sessionId: oldSid })
  db.receiveMessage({ workId, kind: 'request', bodyPreview: text, payload: { role: 'request', text }, wake: true })
  const claim = db.claimReady({ workId })
  db.beginDeliveryAttempt({ workId, claimToken: claim.claimToken, throughSeq: claim.claimedInboxSeq, sessionId: oldSid, idempotencyKey: key })
  root.agents.get(oldSid).send(createUserMessage({ content: [{ type: 'text', text }], source: {
    kind: SOURCE_KIND, form: 'relay', role: 'request', idempotencyKey: key, transferId: key,
    coordWorkId: workId, coordClaimToken: claim.claimToken, coordDeliveryKey: key, coordThroughSeq: claim.claimedInboxSeq,
  } }), 'next-turn', false)
  await root.sessions.flush(root.sessions.get(oldSid))
  db.rebindSession(workId, sid)

  const snapshotDir = mkdtempSync(join(tmpdir(), 'dsb-earlier-part-r5-'))
  tempDirs.push(snapshotDir)
  cpSync(join(baseDir, 'dsh'), join(snapshotDir, 'dsh'), { recursive: true })
  const snapshotHome = join(snapshotDir, 'bot-home')
  cpSync(home, snapshotHome, { recursive: true, filter: excludeHomeLock })
  await root.fiber.dispose()

  let block = true
  const oldObservation = Promise.withResolvers()
  t.after(() => oldObservation.resolve())
  const reopenedHost = await createRealDshHost(t, {
    existingHome: snapshotHome,
    existingRootDir: snapshotDir,
    beforeMount: fakeRoot => {
      const observe = fakeRoot.sessionQuery.observeSession
      fakeRoot.sessionQuery.observeSession = async function (id, opts, ...rest) {
        if (id === oldSid && block && opts?.projectionMode === 'all') await oldObservation.promise
        return observe.call(this, id, opts, ...rest)
      }
    },
  })
  const reopened = reopenedHost.rt
  reopened.dispatchActivationTimeoutMs = 500
  assert.equal((await reopened.queryDeliveryStatus(sid, { idempotencyKey: key })).status, 'not_found')
  assert.equal((await reopened.queryDeliveryStatus(oldSid, { idempotencyKey: key })).status, 'queued')

  await reopened.adoptLiveWork()
  const after = reopened.coordDb.getWork(workId)
  assert.equal(after.status, 'running')
  assert.equal(after.activeDeliveryKey, key, 'unknown earlier-part state preserves the original key')
  assert.equal(reopenedHost.root.agents.get(sid), undefined, 'startup does not mint a replacement delivery')

  block = false
  oldObservation.resolve()
  delete reopened.dispatchActivationTimeoutMs
  await reopened.heldBack()
  const deliveries = () => (reopenedHost.root.agents.get(sid)?.session.snapshotEvents() ?? [])
    .filter(e => e.type === 'user/message' && e.data?.source?.coordWorkId === workId
      && e.data?.content?.some(b => b.text?.includes(text)))
  await settle(() => reopened.coordDb.getWork(workId).status === 'done', SETTLE_MS, 'original parked delivery settles')
  assert.deepEqual(deliveries().map(e => e.data.source.idempotencyKey), [key])
})

test('real DSH cold snapshot: a found earlier part hands on independently of startup recovery', { timeout: 45_000 }, async (t) => {
  const host = await createRealDshHost(t, {})
  const { root, rt, teamDir, baseDir, home } = host
  await rt.adoptLiveWork()
  const bot = await rt.createBot({ name: 'EarlierPartFound', role: 'Tester', model: 'pool-test/m1' })
  const sid = rt.chatOf(bot.id)
  await settle(() => root.agents.get(sid)?.status === 'idle' && root.agents.get(sid)?.session.snapshotEvents().some(e => e.type === 'turn/end'), KICKOFF_WAIT_MS, 'bot kickoff settled')
  const { sessionId: oldSid } = await rt.createManagedSession({ cwd: teamDir })
  rt.state.switching[oldSid] = { botId: bot.id, next: sid }
  await rt.save()

  const db = rt.coordDb
  const workId = 'parked-earlier-part-found-r6'
  const key = 'parked-earlier-part-found-key-r6'
  const text = 'Unique request in previous part round six'
  db.createWork({ kind: 'task', originKind: 'bot', workId, botId: bot.id, sessionId: oldSid })
  db.receiveMessage({ workId, kind: 'request', bodyPreview: text, payload: { role: 'request', text }, wake: true })
  const claim = db.claimReady({ workId })
  db.beginDeliveryAttempt({ workId, claimToken: claim.claimToken, throughSeq: claim.claimedInboxSeq, sessionId: oldSid, idempotencyKey: key })
  root.agents.get(oldSid).send(createUserMessage({ content: [{ type: 'text', text }], source: {
    kind: SOURCE_KIND, form: 'relay', role: 'request', idempotencyKey: key, transferId: key,
    coordWorkId: workId, coordClaimToken: claim.claimToken, coordDeliveryKey: key, coordThroughSeq: claim.claimedInboxSeq,
  } }), 'next-turn', false)
  await root.sessions.flush(root.sessions.get(oldSid))
  db.rebindSession(workId, sid)

  const snapshotDir = mkdtempSync(join(tmpdir(), 'dsb-earlier-part-found-r6-'))
  tempDirs.push(snapshotDir)
  cpSync(join(baseDir, 'dsh'), join(snapshotDir, 'dsh'), { recursive: true })
  const snapshotHome = join(snapshotDir, 'bot-home')
  cpSync(home, snapshotHome, { recursive: true, filter: excludeHomeLock })
  await root.fiber.dispose()

  let block = true
  let activationObservations = 0
  const oldObservation = Promise.withResolvers()
  t.after(() => { block = false; oldObservation.resolve() })
  const reopenedHost = await createRealDshHost(t, {
    existingHome: snapshotHome,
    existingRootDir: snapshotDir,
    beforeMount: fakeRoot => {
      const observe = fakeRoot.sessionQuery.observeSession
      fakeRoot.sessionQuery.observeSession = async function (id, opts, ...rest) {
        // The cold inbox proof uses projectionMode=all and stays fast. Only the physical
        // activation read (no projection option) is held, reproducing a stuck source part.
        if (id === oldSid && block && opts === undefined) {
          activationObservations += 1
          await oldObservation.promise
        }
        return observe.call(this, id, opts, ...rest)
      }
    },
  })
  const reopened = reopenedHost.rt
  reopened.dispatchActivationTimeoutMs = 1500
  reopened.dispatchActivationCancelTimeoutMs = 1500
  assert.equal((await reopened.queryDeliveryStatus(sid, { idempotencyKey: key })).status, 'not_found')
  assert.equal((await reopened.queryDeliveryStatus(oldSid, { idempotencyKey: key })).status, 'queued')

  const pendingWorkId = 'unbound-during-held-part-r6'
  reopened.coordDb.createWork({ workId: pendingWorkId, kind: 'task', originKind: 'bot', botId: bot.id, logicalAddress: `task:${pendingWorkId}`, meta: { pendingSessionBind: true } })
  reopened.coordDb.receiveMessage({ workId: pendingWorkId, kind: 'request', bodyPreview: 'Bind during held-part recovery', payload: { role: 'request', text: 'Bind during held-part recovery' }, wake: true })

  const startup = reopened.adoptLiveWork()
  await settle(() => activationObservations > 0, SETTLE_MS, 'held-part physical activation started')
  await settle(() => reopened.isAdoptingLiveWork() === false, SETTLE_MS, 'startup recovery finishes without waiting for the stuck source part')
  await startup
  await settle(() => reopened.coordDb.getWork(pendingWorkId).status === 'done', SETTLE_MS, 'pendingSessionBind delegation completes while the old part is still stuck')
  assert.equal(reopened.coordDb.getWork(pendingWorkId).sessionId, sid)
  assert.equal(reopened.coordDb.getWork(workId).status, 'running')
  assert.equal(reopened.coordDb.getWork(workId).activeDeliveryKey, key, 'stuck handoff preserves the original key')

  block = false
  oldObservation.resolve()
  delete reopened.dispatchActivationTimeoutMs
  delete reopened.dispatchActivationCancelTimeoutMs
  const deliveries = () => (reopenedHost.root.agents.get(sid)?.session.snapshotEvents() ?? [])
    .filter(e => e.type === 'user/message' && e.data?.source?.coordWorkId === workId
      && e.data?.content?.some(b => b.text?.includes(text)))
  await settle(() => reopened.coordDb.getWork(workId).status === 'done', SETTLE_MS, 'original parked delivery settles after activation is released')
  await reopened.heldBack()
  assert.deepEqual(deliveries().map(e => e.data.source.idempotencyKey), [key], 'the original key is submitted exactly once')
})

test('real DSH cold snapshot: pending handoff capability activation is bounded and later targets are independent', { timeout: 45_000 }, async (t) => {
  const original = await createRealDshHost(t, {})
  const { root, rt, home, teamDir, baseDir } = original
  await rt.adoptLiveWork()
  async function prepare(label) {
    const bot = await rt.createBot({ name: label, role: 'Test member', model: 'pool-test/m1' })
    const target = rt.chatOf(bot.id)
    await settle(() => root.agents.get(target)?.status === 'idle' && root.agents.get(target)?.session.snapshotEvents().some(e => e.type === 'turn/end'), KICKOFF_WAIT_MS, `${label} kickoff settled`)
    const { sessionId: source } = await rt.createManagedSession({ cwd: teamDir })
    const text = `Preserved request for ${label}`
    root.agents.get(source).send(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', transferId: label } }), 'next-turn', false)
    await root.sessions.flush(root.sessions.get(source))
    return { bot, source, target, text }
  }
  const blocked = await prepare('Blocked Target')
  const ready = await prepare('Already Indexed')
  const late = await prepare('Later Handoff')
  rt.state.capabilities ??= {}
  rt.state.capabilities.items ??= {}
  rt.state.capabilities.items['fixture-skill'] = { kind: 'skill', name: 'fixture-skill', content: 'Fixture instructions.', createdBy: blocked.bot.id, createdAt: 1, updatedAt: 1 }
  rt.state.bots[blocked.bot.id].capabilities = ['fixture-skill']
  const owner = ({ bot, target }) => ({ botId: bot.id, next: target })
  rt.state.switching[blocked.source] = { ...owner(blocked), handoffPending: true, handoffMeta: { bare: true } }
  rt.state.switching[ready.source] = owner(ready)
  await rt.save()
  const snapshotDir = mkdtempSync(join(tmpdir(), 'dsb-r6-handoff-positive-'))
  tempDirs.push(snapshotDir)
  cpSync(join(baseDir, 'dsh'), join(snapshotDir, 'dsh'), { recursive: true })
  const snapshotHome = join(snapshotDir, 'bot-home')
  cpSync(home, snapshotHome, { recursive: true, filter: excludeHomeLock })
  await root.fiber.dispose()

  const observationEntered = Promise.withResolvers()
  const release = Promise.withResolvers()
  let block = true
  const restarted = await createRealDshHost(t, {
    existingHome: snapshotHome,
    existingRootDir: snapshotDir,
    beforeMount(r) {
      const observe = r.sessionQuery.observeSession
      r.sessionQuery.observeSession = async function (sid, opts, ...rest) {
        if (block && sid === blocked.target && opts === undefined) {
          observationEntered.resolve()
          await release.promise
        }
        return observe.call(this, sid, opts, ...rest)
      }
    },
  })
  const { root: rr, rt: recovered } = restarted
  const deliveries = entry => (rr.agents.get(entry.target)?.session.snapshotEvents() ?? [])
    .filter(e => e.type === 'user/message' && e.data?.content?.some(b => b.text?.includes(entry.text)))
  const handoffCommitted = entry => (rr.agents.get(entry.target)?.session.snapshotEvents() ?? [])
    .some(e => e.type === 'user/message' && (e.data?.source ?? e.data?.message?.source)?.handoff === true)
  const optionsSeen = []
  const resolveAgent = recovered.resolveAgent
  recovered.resolveAgent = (sid, options) => {
    if (sid === blocked.target) optionsSeen.push(options ?? null)
    return resolveAgent(sid, options)
  }
  const activationTimeoutMs = 1500
  const activationCancelTimeoutMs = 2500
  recovered.dispatchActivationTimeoutMs = activationTimeoutMs
  recovered.dispatchActivationCancelTimeoutMs = activationCancelTimeoutMs
  let initial
  let recheck
  try {
    await recovered.adoptLiveWork()
    assert.equal(recovered.state.switching[blocked.source]?.handoffPending, true)
    assert.deepEqual(recovered.state.bots[blocked.bot.id].capabilities, ['fixture-skill'])
    initial = recovered.heldBack()
    await Promise.race([
      observationEntered.promise,
      delay(SETTLE_MS).then(() => { throw new Error('blocked target activation never started') }),
    ])
    await settle(() => deliveries(ready).length === 1, SETTLE_MS, 'independent target included in initial batch forwards while the blocked target is stuck')
    recovered.state.switching[late.source] = owner(late)
    await recovered.save()
    recheck = recovered.heldBack()
    await settle(() => deliveries(late).length === 1, SETTLE_MS, 'later independent target forwards without waiting for the blocked target')
    assert.equal(deliveries(blocked).length, 0)
    assert.deepEqual(optionsSeen[0], { activationTimeoutMs, activationCancelTimeoutMs })
    await Promise.race([
      Promise.all([initial, recheck]),
      delay(SETTLE_MS).then(() => { throw new Error('blocked target activation did not exit boundedly') }),
    ])
    assert.equal(deliveries(blocked).length, 0)
    block = false
    release.resolve()
    delete recovered.dispatchActivationTimeoutMs
    delete recovered.dispatchActivationCancelTimeoutMs
    await recovered.heldBack()
    await settle(() => handoffCommitted(blocked), SETTLE_MS, 'blocked target handoff commits after its activation is released')
    await recovered.heldBack()
    await settle(() => deliveries(blocked).length === 1, SETTLE_MS, 'blocked target forwards after its activation is released')
    assert.equal(deliveries(ready).length, 1)
    assert.equal(deliveries(late).length, 1)
    assert.equal(deliveries(blocked).length, 1)
  } finally {
    block = false
    release.resolve()
    await initial?.catch(() => {})
    await recheck?.catch(() => {})
  }
})

test('real DSH retarget during an unacknowledged forward does not duplicate the transferred input', { timeout: 45_000 }, async (t) => {
  const { root, rt, teamDir, seenPrompts } = await createRealDshHost(t, {})
  await rt.adoptLiveWork()
  const bot = await rt.createBot({ name: 'Retarget Fixture', role: 'Tester', model: 'pool-test/m1' })
  const target = rt.chatOf(bot.id)
  await settle(() => root.agents.get(target)?.status === 'idle' && root.agents.get(target)?.session.snapshotEvents().some(e => e.type === 'turn/end'), KICKOFF_WAIT_MS, 'kickoff settled')
  const { sessionId: source } = await rt.createManagedSession({ cwd: teamDir })
  const sourceAgent = root.agents.get(source)
  const text = 'Independent review request to run only once'
  const transferId = 'handoff-retarget-original'
  const hasSource = () => sourceAgent.inbox.nextTurn.some(m => m.source?.transferId === transferId)
  const count = sid => (root.agents.get(sid)?.session.snapshotEvents() ?? []).filter(e => e.type === 'user/message' && e.data?.source?.transferId === transferId).length
  const modelCalls = () => [...seenPrompts.values()].flat().filter(history => history.some(m => m.role === 'user' && m.text.includes(text))).length
  sourceAgent.send(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', transferId } }), 'next-turn', false)
  await root.sessions.flush(sourceAgent.session)
  rt.state.bots[bot.id].segments = [{ sessionId: source, endedAt: Date.now() - 1000 }]
  rt.state.switching[source] = { botId: bot.id }
  await rt.save()

  const flushEntered = Promise.withResolvers()
  const release = Promise.withResolvers()
  t.after(() => release.resolve())
  const originalFlush = root.sessions.flush
  let held = false
  let firstFinished = false
  root.sessions.flush = async function (session, ...args) {
    const result = await originalFlush.call(this, session, ...args)
    if (session.id === target && !held) {
      held = true
      flushEntered.resolve()
      await release.promise
    }
    return result
  }
  const first = rt.heldBack().finally(() => { firstFinished = true })
  try {
    await Promise.race([flushEntered.promise, delay(2500).then(() => { throw new Error('target forward flush not reached') })])
    await settle(() => count(target) === 1 && root.agents.get(target)?.status === 'idle', 2500, 'first target finished the original request')
    assert.equal(modelCalls(), 1)
    assert.equal(hasSource(), true, 'source keeps the original until the flush caller is released')
    assert.equal(firstFinished, false)

    const next = (await rt.recoverNewPart(bot.id, target, { manual: true, clean: true })).sessionId
    await settle(() => rt.chatOf(bot.id) === next && next !== target && root.agents.get(next)?.status === 'idle', 2500, 'manual new part completed')
    assert.equal(count(next), 0, 'the manual switch itself does not forward the old input')
    const beforeRetry = modelCalls()
    const second = rt.heldBack()
    await delay(500)
    assert.equal(count(next), 0, 'retargeted recovery waits for the in-flight forward instead of duplicating it')
    assert.equal(modelCalls() - beforeRetry, 0, 'retargeted recovery does not start a duplicate model turn')

    release.resolve()
    await Promise.all([first, second])
    assert.equal(hasSource(), false, 'the acknowledged first forward retires the source copy')
    assert.equal(count(target), 1)
    assert.equal(count(next), 0, 'the retargeted successor never receives the same transferId')
    assert.equal(modelCalls(), 1, 'the transferred input reaches the model exactly once')
  } finally {
    release.resolve()
    root.sessions.flush = originalFlush
    await first
  }
})

test('real DSH cold snapshot: queued legacy direct card waits for upgrade migration', { timeout: 45_000 }, async (t) => {
  const { root, rt, home, baseDir } = await createRealDshHost(t, {})
  await rt.adoptLiveWork()
  const bot = await rt.createBot({ name: 'Legacy Card Fixture', role: 'Test member', model: 'pool-test/m1' })
  const sid = rt.chatOf(bot.id)
  await settle(() => root.agents.get(sid)?.status === 'idle' && root.agents.get(sid)?.session.snapshotEvents().some(e => e.type === 'turn/end'), KICKOFF_WAIT_MS, 'bot kickoff settled')
  const workId = 'task:r6-already-enqueued-legacy-card-positive'
  const key = 'coord-direct:r6-parked-legacy-card-positive'
  const continuation = 'r6-parked-legacy-card-positive-token'
  const text = 'Fixture card text from the previous runtime'
  const content = [{ type: 'text', text }]
  const db = rt.coordDb
  db.createWork({ workId, botId: bot.id, kind: 'task', sessionId: sid })
  db.receiveMessage({ workId, kind: 'request', bodyPreview: 'Legacy task fixture', payload: { role: 'request', text: 'Legacy task fixture' }, wake: true })
  const src = { kind: 'user-question-reply', coordWorkId: workId, coordDirectContinuation: true, idempotencyKey: key, coordContinuationToken: continuation }
  const item = { workId, sessionId: sid, idempotencyKey: key, continuationToken: continuation, state: 'pending', content, source: src }
  db.updateWorkMeta(workId, meta => ({ ...meta, pendingDirectContinuations: [item] }))
  const claim = db.claimDirectContinuation({ workId, sessionId: sid, idempotencyKey: key, continuationToken: continuation })
  assert.equal(claim.claimed, true)
  root.agents.get(sid).send(createUserMessage({ content, source: { ...src, coordClaimToken: claim.claimToken, coordDeliveryKey: key } }), 'next-turn', false, { idempotencyKey: key })
  await root.sessions.flush(root.sessions.get(sid))
  db.updateWorkMeta(workId, meta => ({ ...meta, pendingDirectContinuations: [{ ...item, state: 'enqueued', claimToken: claim.claimToken }] }))
  const pick = e => e.type === 'user/message' && e.data?.source?.idempotencyKey === key
  assert.equal(root.agents.get(sid).session.snapshotEvents().filter(pick).length, 0)
  assert.equal((await rt.queryDeliveryStatus(sid, { idempotencyKey: key })).status, 'queued')
  const snapshotDir = mkdtempSync(join(tmpdir(), 'dsb-r6-legacy-card-positive-'))
  tempDirs.push(snapshotDir)
  cpSync(join(baseDir, 'dsh'), join(snapshotDir, 'dsh'), { recursive: true })
  const snapshotHome = join(snapshotDir, 'bot-home')
  cpSync(home, snapshotHome, { recursive: true, filter: excludeHomeLock })
  await root.fiber.dispose()

  const reopened = await createRealDshHost(t, { existingHome: snapshotHome, existingRootDir: snapshotDir })
  const recovered = reopened.rt
  const committed = () => (reopened.root.agents.get(sid)?.session.snapshotEvents() ?? []).filter(pick).length
  const calls = () => [...reopened.seenPrompts.values()].flat().filter(history => history.some(m => m.role === 'user' && m.text.includes(text))).length
  let targetActivations = 0
  const resolveAgent = recovered.resolveAgent
  recovered.resolveAgent = (sessionId, options) => {
    if (sessionId === sid) targetActivations += 1
    return resolveAgent(sessionId, options)
  }
  const migrationEntered = Promise.withResolvers()
  const migration = recovered.reconcileTasksAfterRestart
  recovered.reconcileTasksAfterRestart = (...args) => {
    migrationEntered.resolve({
      committed: committed(),
      modelCalls: calls(),
      targetActivations,
      workStatus: recovered.coordDb.getWork(workId).status,
    })
    return migration(...args)
  }
  const startup = recovered.adoptLiveWork()
  const timeout = label => delay(1800).then(() => { throw new Error(label) })
  const atMigrationEntry = await Promise.race([migrationEntered.promise, timeout('legacy migration did not reach its gate')])
  assert.equal(atMigrationEntry.committed, 0)
  assert.equal(atMigrationEntry.modelCalls, 0)
  assert.equal(atMigrationEntry.targetActivations, 0)
  assert.equal(atMigrationEntry.workStatus, 'running')
  await startup
  assert.equal(recovered.coordDb.getWork(workId).status, 'stopped')
  assert.equal(committed(), 0)
  assert.equal(calls(), 0)
})

test('real DSH retired legacy task switching entry shares foreground heldBack ownership across B->C retarget', { timeout: 45_000 }, async (t) => {
  const { root, rt, teamDir, seenPrompts } = await createRealDshHost(t, {})
  await rt.adoptLiveWork()
  const bot = await rt.createBot({ name: 'Migrated Retarget Fixture', role: 'Tester', model: 'pool-test/m1' })
  const targetB = rt.chatOf(bot.id)
  await settle(() => root.agents.get(targetB)?.status === 'idle' && root.agents.get(targetB)?.session.snapshotEvents().some(e => e.type === 'turn/end'), KICKOFF_WAIT_MS, 'kickoff settled')

  const { sessionId: sourceA } = await rt.createManagedSession({ cwd: teamDir })
  const { sessionId: taskSource } = await rt.createManagedSession({ cwd: teamDir })
  const { sessionId: taskTarget } = await rt.createManagedSession({ cwd: teamDir })
  const task = {
    id: 'legacy-retarget-task',
    title: 'Retired legacy task',
    status: 'running',
    sessionId: taskTarget,
    segments: [{ sessionId: taskSource, endedAt: Date.now() - 1500 }],
  }
  rt.state.bots[bot.id].segments = [{ sessionId: sourceA, endedAt: Date.now() - 1000 }]
  ;(rt.state.bots[bot.id].tasks ??= []).push(task)
  rt.state.switching[sourceA] = { botId: bot.id }
  rt.state.switching[taskSource] = { botId: bot.id, next: taskTarget }
  await rt.save()
  const retired = await rt.reconcileTasksAfterRestart()
  assert.equal(retired.retiredStateTasks, 1)
  assert.equal(task.status, 'stopped')
  assert.equal(rt.taskOwners.has(taskTarget), false)

  const transferId = 'transfer-migrated-retarget-unique'
  const marker = 'UNIQUE_MIGRATED_RETARGET_MARKER'
  const sourceAgent = root.agents.get(sourceA)
  sourceAgent.send(createUserMessage({
    content: [{ type: 'text', text: marker }],
    source: { kind: 'user', transferId },
  }), 'next-turn', false, { idempotencyKey: transferId })
  await root.sessions.flush(sourceAgent.session)

  const flushEntered = Promise.withResolvers()
  const releaseFlush = Promise.withResolvers()
  t.after(() => releaseFlush.resolve())
  let delayedFlush = false
  const origFlush = root.sessions.flush.bind(root.sessions)
  root.sessions.flush = async (session) => {
    const result = await origFlush(session)
    const hasMarker = session?.id === targetB
      && session.snapshotEvents().some(e => e.type === 'user/message' && e.data?.source?.transferId === transferId)
    if (!delayedFlush && hasMarker) {
      delayedFlush = true
      flushEntered.resolve()
      await releaseFlush.promise
    }
    return result
  }

  let firstHeldBack
  try {
    firstHeldBack = rt.heldBack()
    await Promise.race([
      flushEntered.promise,
      delay(5000).then(() => { throw new Error('initial B forward flush never entered') }),
    ])
    const countTransfer = sid => (root.agents.get(sid)?.session.snapshotEvents() ?? [])
      .filter(e => e.type === 'user/message' && e.data?.source?.transferId === transferId).length
    assert.equal(countTransfer(targetB), 1)
    await settle(() => root.agents.get(targetB)?.status === 'idle', 5000, 'targetB turn settled before retarget')

    const targetC = (await rt.recoverNewPart(bot.id, targetB, { manual: true, clean: true })).sessionId
    await settle(() => rt.chatOf(bot.id) === targetC && targetC !== targetB && root.agents.get(targetC)?.status === 'idle', 2500, 'manual new part completed')

    const secondHeldBack = rt.heldBack()
    await delay(500)
    assert.equal(countTransfer(targetC), 0, 'retargeted C must not receive a duplicate forward while A->B flush is in flight')

    releaseFlush.resolve()
    await Promise.all([firstHeldBack, secondHeldBack])
    await rt.heldBack()

    assert.equal(countTransfer(targetB), 1)
    assert.equal(countTransfer(targetC), 0)
    const modelCalls = [...seenPrompts.values()].flat()
      .filter(history => history.some(m => m.role === 'user' && m.text.includes(marker))).length
    assert.equal(modelCalls, 1)
  } finally {
    root.sessions.flush = origFlush
    releaseFlush.resolve()
    await firstHeldBack?.catch(() => {})
  }
})

test('real DSH cold startup: heldBack automatically hands off to the new foreground key when legacy task migration rekeys a sampled source', { timeout: 45_000 }, async (t) => {
  const warm = await createRealDshHost(t, {})
  const { root, rt, home, baseDir, teamDir } = warm
  await rt.adoptLiveWork()
  const bot = await rt.createBot({ name: 'Cold Rekey Fixture', role: 'Tester', model: 'pool-test/m1' })
  const dm = rt.chatOf(bot.id)
  await settle(() => root.agents.get(dm)?.status === 'idle' && root.agents.get(dm)?.session.snapshotEvents().some(e => e.type === 'turn/end'), KICKOFF_WAIT_MS, 'kickoff settled')

  const { sessionId: sourceId } = await rt.createManagedSession({ cwd: teamDir })
  const { sessionId: taskTarget } = await rt.createManagedSession({ cwd: teamDir })
  const sourceAgent = root.agents.get(sourceId)
  const transferId = 'cold-rekey-auto-handoff'
  const text = 'Pending legacy task input must auto-forward after rekey'
  sourceAgent.send(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', transferId } }), 'next-turn', false)
  await root.sessions.flush(sourceAgent.session)

  const taskId = 'cold-rekey-legacy-task'
  ;(rt.state.bots[bot.id].tasks ??= []).push({
    id: taskId,
    sessionId: taskTarget,
    title: 'Active legacy task',
    status: 'running',
    segments: [{ sessionId: sourceId, endedAt: Date.now() }],
  })
  rt.state.switching[sourceId] = { botId: bot.id, next: taskTarget }
  await rt.save()

  const snapshotDir = mkdtempSync(join(tmpdir(), 'dsb-cold-rekey-'))
  tempDirs.push(snapshotDir)
  cpSync(join(baseDir, 'dsh'), join(snapshotDir, 'dsh'), { recursive: true })
  const snapshotHome = join(snapshotDir, 'bot-home')
  cpSync(home, snapshotHome, { recursive: true, filter: excludeHomeLock })
  await root.fiber.dispose()

  const handOnHeldEntered = Promise.withResolvers()
  const migrationMayStart = Promise.withResolvers()
  const recoveryMayScan = Promise.withResolvers()
  const migrated = Promise.withResolvers()
  t.after(() => {
    migrationMayStart.resolve()
    recoveryMayScan.resolve()
  })
  let heldPaused = false
  const reopened = await createRealDshHost(t, {
    existingHome: snapshotHome,
    existingRootDir: snapshotDir,
    beforeMount: host => host.provide('schedule', { catalog: async () => [], list: async () => [] }),
    afterRuntime(cold) {
      const load = cold.load
      cold.load = (...args) => {
        const stack = new Error().stack
        if (!heldPaused && stack?.split('\n')[2]?.includes('at handOnHeld')) {
          heldPaused = true
          handOnHeldEntered.resolve()
          return recoveryMayScan.promise.then(() => load(...args))
        }
        return load(...args)
      }
      const maps = cold.adoptLiveTurnMaps
      cold.adoptLiveTurnMaps = async (...args) => {
        await migrationMayStart.promise
        return maps?.(...args)
      }
      const migrate = cold.reconcileTasksAfterRestart
      cold.reconcileTasksAfterRestart = async (...args) => {
        const outcome = await migrate(...args)
        migrated.resolve(outcome)
        return outcome
      }
    },
  })

  const cold = reopened.rt
  assert.equal(cold.schedulesPending(), false)
  await Promise.race([
    handOnHeldEntered.promise,
    delay(5000).then(() => { throw new Error('startup recovery never entered handOnHeld') }),
  ])
  assert.equal(cold.state.bots[bot.id].tasks.find(x => x.id === taskId)?.status, 'running')
  // Wait past the 3s startup timer so both startup entry points sample the legacy task key.
  await delay(3300)
  assert.equal(cold.taskOwners.has(taskTarget), true)

  migrationMayStart.resolve()
  const outcome = await Promise.race([
    migrated.promise,
    delay(5000).then(() => { throw new Error('startup did not retire legacy task') }),
  ])
  assert.equal(outcome.retiredStateTasks, 1)
  assert.equal(cold.taskOwners.has(taskTarget), false)

  recoveryMayScan.resolve()
  await cold.adoptLiveWork()

  const count = sid => (reopened.root.agents.get(sid)?.session.snapshotEvents() ?? [])
    .filter(e => e.type === 'user/message' && e.data?.source?.transferId === transferId).length
  const calls = () => [...reopened.seenPrompts.values()].flat()
    .filter(history => history.some(m => m.role === 'user' && m.text.includes(text))).length

  // Without calling heldBack() manually or sending a new message, DM must auto-receive strictly once.
  await settle(
    () => count(dm) === 1 && reopened.root.agents.get(dm)?.status === 'idle' && cold.state.switching[sourceId] === undefined,
    SETTLE_MS,
    'rekeyed heldBack source must auto-forward to foreground chat and clear state.switching',
  )
  const inbox = await cold.readSessionInbox(sourceId)
  assert.equal(inbox.nextTurn.some(m => m.source?.transferId === transferId), false, 'source inbox copy must be cleared')
  assert.equal(count(taskTarget), 0, 'retired task target must never receive a copy')
  assert.equal(calls(), 1, 'forwarded input must reach the model strictly once')
})

test('real DSH SessionPool distinguishes archived sessions (archived: true), retries transient disposal, and cold-recovers archived held input', { timeout: 45_000 }, async (t) => {
  const { root, rt, teamDir, baseDir, home, seenPrompts } = await createRealDshHost(t, {
    idleUnloadMs: 60_000,
    beforeMount: host => host.provide('schedule', { catalog: async () => [], list: async () => [] }),
  })
  await rt.load()

  const { sessionId: archivedSid } = await rt.createManagedSession({ cwd: teamDir })
  await root.workspaceRegistry.archiveSession(archivedSid, { stopActivity: true })
  await settle(() => root.agents.get(archivedSid) === undefined, SETTLE_MS, 'archived session unloaded')

  await assert.rejects(
    rt.resolveAgent(archivedSid),
    err => err?.code === 'session/not-found' && err?.archived === true,
    'archived session must reject with session/not-found and archived: true',
  )
  const coldInbox = await rt.readSessionInbox(archivedSid, { allowHydration: false })
  assert.equal(coldInbox?.inboxPresent, true, 'archived session remains cold-readable via readSessionInbox')

  // Real DSH transient disposal race: hold teardown inside awaitSessionRelease so
  // resolveAgent collides with an in-flight dispose and must wait + recover instead of
  // failing with session/not-found.
  const { sessionId: racingSid } = await rt.createManagedSession({ cwd: teamDir })
  const releaseGate = Promise.withResolvers()
  const releaseEntered = Promise.withResolvers()
  const origAwaitRelease = rt.awaitSessionRelease
  rt.awaitSessionRelease = async (id) => {
    if (id === racingSid) {
      releaseEntered.resolve()
      await releaseGate.promise
    }
    return origAwaitRelease?.(id)
  }
  const evictPromise = rt.evictIdleSessions({ idleUnloadMs: 0 })
  let resolvePromise
  try {
    await releaseEntered.promise
    assert.equal(rt.isSessionDisposing(racingSid), true)
    resolvePromise = rt.resolveAgent(racingSid, { activationTimeoutMs: SETTLE_MS })
  } finally {
    rt.awaitSessionRelease = origAwaitRelease
    releaseGate.resolve()
  }
  await evictPromise
  const recovered = await resolvePromise
  assert.equal(recovered.id, racingSid, 'transient disposing race must wait and re-activate instead of failing as session/not-found')

  // Real DSH end-to-end archived held recovery across cold restart: queue a message on an old part,
  // restart cold so it sits unread on disk, archive it before handOnHeld runs, and verify cold-read
  // recovery forwards the message to the successor without waking the archived source.
  const bot = await rt.createBot({ name: 'ArchRecover', role: 'Tester', model: 'pool-test/m1' })
  const oldPartId = rt.chatOf(bot.id)
  await waitKickoffs(root, rt, seenPrompts, [oldPartId])
  const { sessionId: newPartId } = await rt.createManagedSession({ cwd: teamDir })
  const oldAgent = await rt.resolveAgent(oldPartId)
  oldAgent.send(createUserMessage({
    content: [{ type: 'text', text: 'Archived part cold recovery message' }],
    source: { kind: 'user', transferId: 'tr-real-arch-1' },
  }), 'next-turn', false)
  await root.sessions.flush(oldAgent.session)
  rt.state.bots[bot.id].sessionId = newPartId
  rt.state.bots[bot.id].segments = [{ number: 1, sessionId: oldPartId }, { number: 2, sessionId: newPartId }]
  rt.state.switching[oldPartId] = { botId: bot.id }
  await rt.save()

  const snapshotDir = mkdtempSync(join(tmpdir(), 'dsb-cold-arch-recover-'))
  tempDirs.push(snapshotDir)
  cpSync(join(baseDir, 'dsh'), join(snapshotDir, 'dsh'), { recursive: true })
  const snapshotHome = join(snapshotDir, 'bot-home')
  cpSync(home, snapshotHome, { recursive: true, filter: excludeHomeLock })
  await root.fiber.dispose()

  const reopened = await createRealDshHost(t, {
    existingHome: snapshotHome,
    existingRootDir: snapshotDir,
    beforeMount: async host => {
      // Schedule attachment can start heldBack as soon as the runtime mounts.
      await host.workspaceRegistry.archiveSession(oldPartId)
      const archived = await host.sessionQuery.observeSession(oldPartId, { projectionMode: 'all' })
      try {
        assert.equal(archived.source, 'prepared')
        const queued = archived.projections?.values?.inbox?.['next-turn'] ?? []
        assert.deepEqual(queued.map(msg => msg.source?.transferId), ['tr-real-arch-1'], 'persisted inbox remains on disk after cold archive')
      } finally {
        archived?.[Symbol.dispose]?.()
      }
      host.provide('schedule', { catalog: async () => [], list: async () => [] })
    },
  })

  await reopened.rt.heldBack()
  assert.equal(reopened.rt.state.switching[oldPartId], undefined, 'archived source switching record must settle after cold forward')
  const newAgent = await reopened.rt.resolveAgent(newPartId)
  await settle(
    () => [...(newAgent.session.snapshotEvents() ?? [])].some(
      ev => ev.type === 'user/message' && ev.data?.source?.transferId === 'tr-real-arch-1',
    ) || [...newAgent.inbox.nextTurn, ...newAgent.inbox.nextStep].some(
      msg => msg?.source?.transferId === 'tr-real-arch-1',
    ),
    SETTLE_MS,
    'queued input from archived source must be cold-read and forwarded to successor',
  )
  assert.ok(reopened.root.agents.get(oldPartId) === undefined, 'handoff must leave the archived source cold')
})

test('real DSH SessionPool respects warm idle local-agent CLI keepalive, never pins suspended sessions, and unloads on force or post-expiry', async (t) => {
  const { root, rt, seenPrompts } = await createRealDshHost(t, {
    idleUnloadMs: 120,
    sessionIdleSweepMs: 60_000,
  })
  await rt.load()

  let clockNow = 0
  const pendingTimers = new Map()
  const clock = {
    setTimeout: (fn, ms) => {
      const handle = {}
      pendingTimers.set(handle, { at: clockNow + ms, fn })
      return handle
    },
    clearTimeout: (handle) => { pendingTimers.delete(handle) },
    advance(ms) {
      const target = clockNow + ms
      for (;;) {
        let due
        for (const [handle, entry] of pendingTimers) {
          if (entry.at <= target && (due === undefined || entry.at < pendingTimers.get(due).at)) due = handle
        }
        if (due === undefined) break
        const entry = pendingTimers.get(due)
        pendingTimers.delete(due)
        clockNow = Math.max(clockNow, entry.at)
        entry.fn()
      }
      clockNow = target
    },
  }
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    idleCloseMs: 10 * 60_000,
    idleSessionCloseMs: 45 * 60_000,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    spawnEngine: () => ({
      async closeSession() {},
      forget() {},
      async close() {},
    }),
  })
  t.after(() => adapter.dispose())

  const seedLive = (sid, state) => {
    const live = adapter.createLive({
      sessionId: sid,
      route: 'local-antigravity',
      spec: { name: 'Antigravity', kind: 'acp', sessionPerProcess: true },
      engine: { async closeSession() {}, forget() {}, async close() {} },
      model: 'default',
      effectivePreset: 'workspace-write',
    })
    live.engineSession = { acpSessionId: `acp-${sid}` }
    live.state = state
    adapter.live.set(sid, live)
    live.scheduleIdle()
    return live
  }

  const warmBot = await rt.createBot({ name: 'WarmCli', role: 'Worker', model: 'pool-test/m1' })
  const forceBot = await rt.createBot({ name: 'ForceCli', role: 'Worker', model: 'pool-test/m1' })
  const suspendedBot = await rt.createBot({ name: 'SuspendedCli', role: 'Worker', model: 'pool-test/m1' })
  const exitedBot = await rt.createBot({ name: 'ExitedCli', role: 'Worker', model: 'pool-test/m1' })
  const sidWarm = rt.chatOf(warmBot.id)
  const sidForce = rt.chatOf(forceBot.id)
  const sidSuspended = rt.chatOf(suspendedBot.id)
  const sidExited = rt.chatOf(exitedBot.id)
  await waitKickoffs(root, rt, seenPrompts, [sidWarm, sidForce, sidSuspended, sidExited])

  assert.equal(typeof rt.hasWarmLocalAgentSession, 'function', 'createRuntime wires rt.hasWarmLocalAgentSession from local-agents')
  assert.equal(rt.hasWarmLocalAgentSession(sidWarm), false, 'non-CLI session reports not warm')

  const warmLive = seedLive(sidWarm, 'idle')
  seedLive(sidForce, 'idle')
  seedLive(sidSuspended, 'suspended')
  const exitedLive = seedLive(sidExited, 'idle')
  exitedLive.engineSession.dead = true
  rt.hasWarmLocalAgentSession = id => adapter.hasWarmSession(id)

  assert.equal(adapter.hasWarmSession(sidWarm), true, 'idle live with armed 45m timer reports warm')
  assert.equal(adapter.hasWarmSession(sidForce), true)
  assert.equal(adapter.hasWarmSession(sidSuspended), false, 'suspended live must NOT be treated as bounded warm keepalive')
  assert.equal(adapter.hasWarmSession(sidExited), false, 'exited CLI handle must NOT report warm')

  // Periodic sweeps past idleUnloadMs keep warm idle CLI sessions alive,
  // while suspended or exited CLI handles are evicted normally.
  await delay(180)
  const swept = await rt.evictIdleSessions()
  assert.deepEqual(new Set(swept.evicted), new Set([sidSuspended, sidExited]), 'periodic sweep skips warm idle sessions but evicts suspended and exited CLI sessions')
  assert.ok(root.agents.get(sidWarm) !== undefined)
  assert.ok(root.agents.get(sidForce) !== undefined)
  assert.equal(root.agents.get(sidSuspended), undefined)
  assert.equal(root.agents.get(sidExited), undefined)

  // Explicit forceIds eviction still unloads immediately even while warm.
  const forced = await rt.evictIdleSessions({ forceIds: [sidForce] })
  assert.deepEqual(forced.evicted, [sidForce])
  assert.equal(root.agents.get(sidForce), undefined)

  // Advancing past 10m still keeps the warm CLI session alive (45m keepalive).
  clock.advance(25 * 60_000)
  assert.equal(warmLive.dead, false)
  assert.equal(adapter.hasWarmSession(sidWarm), true)
  assert.deepEqual((await rt.evictIdleSessions()).evicted, [])

  // Once the adapter's own 45m keepalive expires and closes the CLI live,
  // hasWarmSession flips to false and periodic idle unload evicts the Session.
  clock.advance(20 * 60_000)
  await delay(20)
  assert.equal(warmLive.dead, true)
  assert.equal(adapter.hasWarmSession(sidWarm), false)
  const expired = await rt.evictIdleSessions()
  assert.deepEqual(expired.evicted, [sidWarm])
  assert.equal(root.agents.get(sidWarm), undefined)
})
