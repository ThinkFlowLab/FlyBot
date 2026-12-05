import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionController from '@deepseek-ai/dsh-api-session-controller'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import SqliteSessionQueryEngine from '@deepseek-ai/dsh-session-query-sqlite'
import SessionTitleService from '@deepseek-ai/dsh-session-title'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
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

const textOf = message => (message?.content ?? []).map(block => block.text ?? '').join('\n')

const settle = async (check, ms = 5000, label = 'condition not reached') => {
  const until = Date.now() + ms
  while (!check() && Date.now() < until) await delay(15)
  assert.ok(check(), typeof label === 'function' ? label() : label)
}

async function createRealDshWebHost(t, {
  baseDir: existingBaseDir,
  holdStreamFor,
  onStream,
} = {}) {
  const baseDir = existingBaseDir ?? mkdtempSync(join(tmpdir(), 'ds-bot-3035-'))
  if (!existingBaseDir) tempDirs.push(baseDir)
  const home = join(baseDir, 'bot-home')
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

  const holdGate = Promise.withResolvers()
  const holdStarted = Promise.withResolvers()
  let heldOnce = false

  class DurabilityTestAdapter extends LlmAdapter {
    async listModels(provider) {
      return [{ provider, id: 'm1', name: 'm1', inputModalities: ['text', 'image'], context: { contextWindow: 128_000 } }]
    }
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text', 'image'], context: { contextWindow: 128_000 } }
    }
    async *stream(options) {
      onStream?.(options)
      const userTexts = options.messages.filter(m => m.role === 'user').map(textOf)
      const lastText = userTexts.at(-1) ?? ''
      if (holdStreamFor && !heldOnce && userTexts.some(t => t.includes(holdStreamFor))) {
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
      const reply = `Ack: ${lastText.slice(0, 64)}`
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: reply }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  root.llm.registerAdapter(['durability-test'], new DurabilityTestAdapter())
  await mountAgentLoopTestHarness(root)

  const defaultSelection = { provider: 'durability-test', model: 'm1' }
  root.provide('agentDefaultModel', {
    currentSelection: () => ({ ...defaultSelection }),
    saveSelection: async (next) => { Object.assign(defaultSelection, next) },
  })

  const routes = new Map()
  root.provide('connection', {
    fetch: {
      register: (route) => {
        routes.set(route.path, route)
        return () => { if (routes.get(route.path) === route) routes.delete(route.path) }
      },
    },
    listen: () => () => {},
  })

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
      mediaTypes: ['image/png', 'image/jpeg'],
    },
    admitPromptContent: async content => content,
  })

  const uploadedFiles = new Map()
  const boundReceipts = new Set()
  root.provide('fileUploads', {
    registerAgentResolver: () => () => {},
    uploadStream: async ({ sessionId, name, data }) => {
      const chunks = []
      for await (const chunk of data) chunks.push(Buffer.from(chunk))
      const receiptId = `rcpt-${randomUUID()}`
      uploadedFiles.set(receiptId, { sessionId, name, bytes: Buffer.concat(chunks) })
      return { receiptId }
    },
    resolve: (agent, receiptId) => {
      const entry = uploadedFiles.get(receiptId)
      if (!entry || entry.sessionId !== agent.id || boundReceipts.has(receiptId)) return undefined
      return { type: 'file', attachment: { attachmentId: `att-${receiptId}`, name: entry.name, bytes: entry.bytes.length } }
    },
    bindPrompt: (_agent, receiptIds) => {
      let committed = false
      return {
        commit() {
          committed = true
          for (const id of receiptIds) boundReceipts.add(id)
        },
        [Symbol.dispose]() {
          if (!committed) return
        },
      }
    },
  })
  root.provide('skills', { register: () => () => {} })
  root.provide('fs', {
    processPathFromHostPath: p => p,
    processPath: p => p,
    resolve: async p => p,
  })
  await root.plugin(SessionController, { nativeOpen: false })

  await (root.workspaceRegistry.resolveByPath(teamDir) ?? root.workspaceRegistry.create(teamDir, 'DS Bot'))

  let rt
  const plugin = {
    name: 'ds-bot-durability-test',
    inject: ['llm', 'tools', 'systemPrompt', 'sessionController', 'sessions', 'sessionTitle', 'workspaceRegistry', 'connection'],
    apply(ctx) {
      rt = createRuntime(ctx, { home, memory: false })
    },
  }
  const fiber = root.plugin(plugin)
  await settle(() => rt !== undefined && routes.has('/api/bot'), 5000, 'ds-bot /api/bot route did not mount')

  const postBot = async (endpoint, payload) => {
    const route = routes.get('/api/bot')
    const response = await route.fetch(new Request('http://127.0.0.1/api/bot', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint, payload }),
    }))
    return { status: response.status, body: await response.json() }
  }

  const uploadBinary = async ({ sessionId, name, bytes }) => {
    const route = routes.get('/api/bot/upload')
    const response = await route.fetch(new Request('http://127.0.0.1/api/bot/upload', {
      method: 'POST',
      headers: {
        'x-upload-kind': 'file',
        'x-file-name': encodeURIComponent(name),
        'x-session-id': sessionId,
        'content-type': 'application/octet-stream',
      },
      body: bytes,
    }))
    return { status: response.status, body: await response.json() }
  }

  // Copies on-disk state immediately without running graceful host shutdown/flush,
  // faithfully simulating an immediate SIGKILL right after HTTP 200.
  const snapshotCrashDisk = () => {
    const crashDir = mkdtempSync(join(tmpdir(), 'ds-bot-3035-crash-'))
    tempDirs.push(crashDir)
    cpSync(baseDir, crashDir, { recursive: true })
    rmSync(join(crashDir, 'bot-home', 'state.lock'), { force: true })
    return crashDir
  }

  t.after(async () => {
    holdGate.resolve()
    try { await fiber?.dispose?.() } catch {}
    try { await root.stop() } catch {}
  })

  return {
    root,
    rt,
    baseDir,
    home,
    dshDir,
    postBot,
    uploadBinary,
    snapshotCrashDisk,
    holdGate,
    holdStarted,
    uploadedFiles,
  }
}

async function readAllHistoryEvents(host, sessionId) {
  const events = []
  let beforeSeq
  for (;;) {
    const page = await host.root.sessionController.page({
      address: { kind: 'session', sessionId },
      ...(beforeSeq !== undefined ? { beforeSeq } : {}),
      maxMessages: 50,
    }, AbortSignal.timeout(5000))
    const batch = (page.records ?? []).map(r => r.event)
    events.unshift(...batch)
    if (!page.hasMore || batch.length === 0) break
    beforeSeq = batch[0].seq
  }
  return events
}

test('Issue #3035: confirmed normal Web DM send survives immediate crash right after HTTP 200 and deduplicates retry', async (t) => {
  const uniqueBody = `NORMAL-DM-${randomUUID()}-` + 'x'.repeat(1830)
  assert.ok(Buffer.byteLength(uniqueBody, 'utf8') >= 1875)

  const host1 = await createRealDshWebHost(t, { holdStreamFor: uniqueBody.slice(0, 24) })
  const state1 = await host1.postBot('state', {})
  assert.equal(state1.status, 200)
  assert.equal(state1.body.ok, true)
  const chief = state1.body.value.bots.find(b => b.id === state1.body.value.mainBotId)
  assert.ok(chief)

  const requestId = `web-dm-normal-${randomUUID()}`
  const sent = await host1.postBot('send', {
    sessionId: chief.id,
    requestId,
    text: uniqueBody,
  })
  assert.equal(sent.status, 200)
  assert.deepEqual(sent.body, { ok: true, value: true })

  // Capture disk IMMEDIATELY after HTTP 200 while host1 is still mid-turn (before dispose/shutdown).
  const crashDir = host1.snapshotCrashDisk()

  const host2 = await createRealDshWebHost(t, { baseDir: crashDir })
  const state2 = await host2.postBot('state', {})
  assert.equal(state2.body.ok, true)
  const chief2 = state2.body.value.bots.find(b => b.id === chief.id)
  assert.equal(chief2.sessionId, chief.sessionId)

  const eventsAfterRestart = await readAllHistoryEvents(host2, chief2.sessionId)
  const matches = eventsAfterRestart.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === uniqueBody)
  assert.equal(matches.length, 1, 'confirmed Web DM message must already be persisted on disk when HTTP 200 returns')
  assert.equal(matches[0].data?.source?.rpcId, requestId)

  // Re-sending with the same requestId after restart must succeed idempotently with zero duplication.
  const retry = await host2.postBot('send', {
    sessionId: chief2.id,
    requestId,
    text: uniqueBody,
  })
  assert.equal(retry.status, 200)
  assert.deepEqual(retry.body, { ok: true, value: true })
  const eventsAfterRetry = await readAllHistoryEvents(host2, chief2.sessionId)
  const matchesAfterRetry = eventsAfterRetry.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === uniqueBody)
  assert.equal(matchesAfterRetry.length, 1, 'retrying with the same requestId must not duplicate the message')
})

test('Issue #3035: confirmed queued Web DM send while Bot is busy survives immediate crash right after HTTP 200', async (t) => {
  const firstPrompt = `HOLD-BUSY-${randomUUID()}`
  const queuedPrompt = `QUEUED-DM-${randomUUID()}-` + 'q'.repeat(1830)

  const host1 = await createRealDshWebHost(t, { holdStreamFor: firstPrompt })
  const state1 = await host1.postBot('state', {})
  const chief = state1.body.value.bots.find(b => b.id === state1.body.value.mainBotId)
  assert.ok(chief)

  // Start Turn 1 and wait until the model stream is actively held open (Bot is busy).
  const firstRes = await host1.postBot('send', {
    sessionId: chief.id,
    requestId: `req-busy-1-${randomUUID()}`,
    text: firstPrompt,
  })
  assert.deepEqual(firstRes.body, { ok: true, value: true })
  await host1.holdStarted.promise

  // Send a queued message while Turn 1 is still running.
  const queuedRequestId = `req-busy-queued-${randomUUID()}`
  const queuedRes = await host1.postBot('send', {
    sessionId: chief.id,
    requestId: queuedRequestId,
    mode: 'queue',
    text: queuedPrompt,
  })
  assert.equal(queuedRes.status, 200)
  assert.deepEqual(queuedRes.body, { ok: true, value: true })

  // Capture disk IMMEDIATELY while Turn 1 is still blocked in flight (no graceful drain).
  const crashDir = host1.snapshotCrashDisk()

  const host2 = await createRealDshWebHost(t, { baseDir: crashDir })
  const state2 = await host2.postBot('state', {})
  const chief2 = state2.body.value.bots.find(b => b.id === chief.id)
  assert.equal(chief2.sessionId, chief.sessionId)

  // Verify the queued message landed durably on disk in the session event log (inbox splice)
  // and is restored into the live Agent inbox / session history when the restarted Host opens it.
  const evidence = await host2.rt.readSessionEvidence(chief2.sessionId)
  assert.equal(evidence.status, 'ok')
  const queuedInInbox = evidence.events.filter(
    ev => ev?.type === 'agent/inbox/spliced'
      && Array.isArray(ev.data?.inserted)
      && ev.data.inserted.some(msg => msg?.source?.rpcId === queuedRequestId && textOf(msg) === queuedPrompt),
  )
  assert.equal(queuedInInbox.length, 1, 'queued Web DM message must be durably flushed into session inbox before HTTP 200')
  const coldInbox = await host2.rt.readSessionInbox(chief2.sessionId)
  assert.ok(
    (coldInbox?.nextTurn ?? []).some(msg => msg?.source?.rpcId === queuedRequestId && textOf(msg) === queuedPrompt),
    `restarted Host cold inbox must contain the durably queued message, got ${JSON.stringify(coldInbox)}`,
  )
  const { agent: recoveredAgent } = await host2.root.sessionController.resolveAgent(chief2.sessionId)
  await settle(() => (recoveredAgent.inbox?.nextTurn ?? []).some(msg => msg?.source?.rpcId === queuedRequestId && textOf(msg) === queuedPrompt)
    || (recoveredAgent.session?.snapshotEvents?.() ?? []).some(
      ev => ev?.type === 'user/message' && ev.data?.source?.rpcId === queuedRequestId && textOf(ev.data) === queuedPrompt,
    ), 5000, 'restarted Host must keep or deliver the durably queued message')

  // Retrying with the same requestId after restart must deduplicate cleanly without inserting a second copy.
  const retry = await host2.postBot('send', {
    sessionId: chief2.id,
    requestId: queuedRequestId,
    mode: 'queue',
    text: queuedPrompt,
  })
  assert.deepEqual(retry.body, { ok: true, value: true })
  const evidenceAfterRetry = await host2.rt.readSessionEvidence(chief2.sessionId)
  const inboxInsertsAfterRetry = evidenceAfterRetry.events.filter(
    ev => ev?.type === 'agent/inbox/spliced'
      && Array.isArray(ev.data?.inserted)
      && ev.data.inserted.some(msg => msg?.source?.rpcId === queuedRequestId && textOf(msg) === queuedPrompt),
  )
  const userMessagesAfterRetry = evidenceAfterRetry.events.filter(
    ev => ev?.type === 'user/message' && ev.data?.source?.rpcId === queuedRequestId && textOf(ev.data) === queuedPrompt,
  )
  assert.equal(inboxInsertsAfterRetry.length, 1, 'retrying a durably queued requestId must not insert a second inbox entry')
  assert.equal(userMessagesAfterRetry.length, 1, 'restarted Host must deliver the recovered queued message exactly once')
})

test('Issue #3035: unconfirmed persistence returns bot/unavailable with client or server-generated requestId and retries idempotently', async (t) => {
  const host = await createRealDshWebHost(t)
  const state = await host.postBot('state', {})
  const chief = state.body.value.bots.find(b => b.id === state.body.value.mainBotId)
  assert.ok(chief)

  const origFlush = host.root.sessions.flush.bind(host.root.sessions)
  const origPrompt = host.root.sessionController.prompt.bind(host.root.sessionController)
  let promptCalls = 0
  host.root.sessionController.prompt = async (req, sig) => {
    promptCalls += 1
    return origPrompt(req, sig)
  }

  // Case 1: client-supplied requestId, first flush fails -> returns bot/unavailable carrying requestId.
  let failFlush = true
  host.root.sessions.flush = async (session) => {
    if (failFlush) return false
    return origFlush(session)
  }

  const clientReqId = `client-req-${randomUUID()}`
  const msg1 = `RETRY-CLIENT-${randomUUID()}`
  const attempt1 = await host.postBot('send', { sessionId: chief.id, requestId: clientReqId, text: msg1 })
  assert.equal(attempt1.status, 200)
  assert.equal(attempt1.body.ok, false)
  assert.equal(attempt1.body.error.code, 'bot/unavailable')
  assert.equal(attempt1.body.error.details.requestId, clientReqId)
  assert.equal(promptCalls, 1)

  // Flush recovers -> retry with same requestId confirms persistence without re-prompting DSH.
  failFlush = false
  const attempt2 = await host.postBot('send', { sessionId: chief.id, requestId: clientReqId, text: msg1 })
  assert.deepEqual(attempt2.body, { ok: true, value: true })
  assert.equal(promptCalls, 1, 'idempotent retry must not submit a duplicate prompt to DSH')

  // Case 2: server-generated requestId (caller omits requestId) -> failure returns generated requestId for safe retry.
  failFlush = true
  const msg2 = `RETRY-SERVER-${randomUUID()}`
  const genAttempt1 = await host.postBot('send', { sessionId: chief.id, text: msg2 })
  assert.equal(genAttempt1.status, 200)
  assert.equal(genAttempt1.body.ok, false)
  assert.equal(genAttempt1.body.error.code, 'bot/unavailable')
  const serverRequestId = genAttempt1.body.error.details.requestId
  assert.equal(typeof serverRequestId, 'string')
  assert.ok(serverRequestId.length > 0, 'unconfirmed send must return server-generated requestId')
  assert.equal(promptCalls, 2)

  failFlush = false
  const genAttempt2 = await host.postBot('send', { sessionId: chief.id, requestId: serverRequestId, text: msg2 })
  assert.deepEqual(genAttempt2.body, { ok: true, value: true })
  assert.equal(promptCalls, 2, 'retry using returned server-generated requestId must not duplicate prompt')

  const crashDir = host.snapshotCrashDisk()
  const host2 = await createRealDshWebHost(t, { baseDir: crashDir })
  const events = await readAllHistoryEvents(host2, chief.sessionId)
  assert.equal(events.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === msg1).length, 1)
  assert.equal(events.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === msg2).length, 1)
})

test('Issue #3035: durability confirmation checks exact receiving session even if Bot foreground rolls over mid-send', async (t) => {
  const host = await createRealDshWebHost(t)
  const state = await host.postBot('state', {})
  const chief = state.body.value.bots.find(b => b.id === state.body.value.mainBotId)
  const receivingSessionId = chief.sessionId

  const origFlush = host.root.sessions.flush.bind(host.root.sessions)
  const origPrompt = host.root.sessionController.prompt.bind(host.root.sessionController)
  const flushedIds = []

  // Create a second live session S2 to represent a rolled-over foreground.
  const { sessionId: movedSessionId } = await host.root.sessionController.create({ workspaceId: state.body.value.workspaceId })
  await host.root.sessionController.resolveAgent(movedSessionId)

  host.root.sessionController.prompt = async (req, sig) => {
    const res = await origPrompt(req, sig)
    if (req.sessionId === receivingSessionId) {
      host.rt.botOf(chief.id).sessionId = movedSessionId
      host.rt.chatOwners.set(movedSessionId, chief.id)
    }
    return res
  }
  host.root.sessions.flush = async (session) => {
    flushedIds.push(session.id)
    if (session.id === receivingSessionId) return false
    return origFlush(session)
  }

  const reqId = `rollover-req-${randomUUID()}`
  const res = await host.postBot('send', { sessionId: chief.id, requestId: reqId, text: 'message on S1 before rollover' })
  assert.equal(res.body.ok, false)
  assert.equal(res.body.error.code, 'bot/unavailable')
  assert.equal(res.body.error.details.requestId, reqId)
  assert.ok(flushedIds.length > 0 && flushedIds.every(id => id === receivingSessionId),
    `expected flush only on receiving session ${receivingSessionId}, got ${JSON.stringify(flushedIds)}`)
})

test('Issue #3035: attachment ownership stays safe across pre-prompt failure, post-prompt unconfirmed flush, and retry', async (t) => {
  const host = await createRealDshWebHost(t)
  const state = await host.postBot('state', {})
  const chief = state.body.value.bots.find(b => b.id === state.body.value.mainBotId)
  assert.ok(chief)

  const pngBase64 = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f80f00000101000518d84e0000000049454e44ae426082', 'hex').toString('base64')
  const fileBase64 = Buffer.from('attachment payload\n', 'utf8').toString('base64')

  // 1) Pre-prompt failure restores staged image + file so retry can still send them.
  const imgPre = (await host.postBot('stage-image', { mediaType: 'image/png', data: pngBase64, name: 'a.png' })).body.value.id
  const filePre = (await host.postBot('stage-file', { name: 'a.txt', data: fileBase64 })).body.value.id
  const origPrompt = host.root.sessionController.prompt.bind(host.root.sessionController)
  let failPromptOnce = true
  host.root.sessionController.prompt = async (req, sig) => {
    if (failPromptOnce) {
      failPromptOnce = false
      throw new Error('pre-prompt transient failure')
    }
    return origPrompt(req, sig)
  }
  const preFailed = await host.postBot('send', { sessionId: chief.id, text: 'try 1', images: [imgPre], files: [filePre] })
  assert.equal(preFailed.body.ok, false)

  const preRetried = await host.postBot('send', { sessionId: chief.id, text: 'try 2', images: [imgPre], files: [filePre] })
  assert.deepEqual(preRetried.body, { ok: true, value: true })
  // Once confirmed, staged ids are consumed and cannot be replayed.
  assert.equal((await host.postBot('send', { sessionId: chief.id, text: '', images: [imgPre] })).body.error.code, 'bot/stale')
  assert.equal((await host.postBot('send', { sessionId: chief.id, text: '', files: [filePre] })).body.error.code, 'bot/stale')

  // 2) Post-prompt unconfirmed flush keeps accepted attachments owned by the admitted requestId:
  //    unrelated sends cannot steal them, while retrying with the returned requestId succeeds once flush recovers.
  const imgPost = (await host.postBot('stage-image', { mediaType: 'image/png', data: pngBase64, name: 'b.png' })).body.value.id
  const binUpload = await host.uploadBinary({ sessionId: chief.id, name: 'b.txt', bytes: Buffer.from('binary upload body') })
  assert.equal(binUpload.body.ok, true)
  const filePost = binUpload.body.value.id

  const origFlush = host.root.sessions.flush.bind(host.root.sessions)
  let failFlush = true
  let promptCalls = 0
  host.root.sessionController.prompt = async (req, sig) => {
    promptCalls += 1
    return origPrompt(req, sig)
  }
  host.root.sessions.flush = async (session) => {
    if (failFlush) return false
    return origFlush(session)
  }

  // Send photo + binary-uploaded file with NO text and NO caller requestId.
  const unconfirmed = await host.postBot('send', { sessionId: chief.id, text: '', images: [imgPost], files: [filePost] })
  assert.equal(unconfirmed.body.ok, false)
  assert.equal(unconfirmed.body.error.code, 'bot/unavailable')
  const serverRequestId = unconfirmed.body.error.details.requestId
  assert.ok(typeof serverRequestId === 'string' && serverRequestId.length > 0)
  assert.equal(promptCalls, 1)

  // Unrelated sends (no requestId or different requestId) must NOT steal the accepted attachments.
  const stealImgNoReq = await host.postBot('send', { sessionId: chief.id, text: 'steal img', images: [imgPost] })
  assert.equal(stealImgNoReq.body.ok, false)
  assert.equal(stealImgNoReq.body.error.code, 'bot/stale')
  const stealFileDiffReq = await host.postBot('send', { sessionId: chief.id, requestId: `other-${randomUUID()}`, text: 'steal file', files: [filePost] })
  assert.equal(stealFileDiffReq.body.ok, false)
  assert.equal(stealFileDiffReq.body.error.code, 'bot/stale')
  assert.equal(promptCalls, 1)

  // Flush recovers -> retrying with the SAME returned requestId and the same attachment refs succeeds idempotently.
  failFlush = false
  const confirmedRetry = await host.postBot('send', {
    sessionId: chief.id,
    requestId: serverRequestId,
    text: '',
    images: [imgPost],
    files: [filePost],
  })
  assert.deepEqual(confirmedRetry.body, { ok: true, value: true })
  assert.equal(promptCalls, 1, 'retrying accepted attachment send with returned requestId must not re-prompt DSH')

  // 3) Retrying an already-admitted requestId with a freshly staged attachment does not consume the unused attachment.
  const unusedImg = (await host.postBot('stage-image', { mediaType: 'image/png', data: pngBase64, name: 'unused.png' })).body.value.id
  const duplicateWithFreshImg = await host.postBot('send', {
    sessionId: chief.id,
    requestId: serverRequestId,
    text: 'dup',
    images: [unusedImg],
  })
  assert.deepEqual(duplicateWithFreshImg.body, { ok: true, value: true })
  assert.equal(promptCalls, 1)
  const freshSendWithUnused = await host.postBot('send', {
    sessionId: chief.id,
    text: 'uses restored attachment',
    images: [unusedImg],
  })
  assert.deepEqual(freshSendWithUnused.body, { ok: true, value: true })
  assert.equal(promptCalls, 2)

  // 4) If confirmSessionFlushed throws unexpectedly, send still returns bot/unavailable with requestId
  //    and keeps accepted attachments consumed.
  const imgThrow = (await host.postBot('stage-image', { mediaType: 'image/png', data: pngBase64, name: 'throw.png' })).body.value.id
  const origConfirm = host.rt.confirmSessionFlushed
  host.rt.confirmSessionFlushed = async () => { throw new Error('disk io exploded') }
  const threwRes = await host.postBot('send', { sessionId: chief.id, text: 'throw flush', images: [imgThrow] })
  host.rt.confirmSessionFlushed = origConfirm
  assert.equal(threwRes.body.ok, false)
  assert.equal(threwRes.body.error.code, 'bot/unavailable')
  const threwReqId = threwRes.body.error.details.requestId
  assert.ok(typeof threwReqId === 'string' && threwReqId.length > 0)
  assert.equal((await host.postBot('send', { sessionId: chief.id, text: 'steal after throw', images: [imgThrow] })).body.error.code, 'bot/stale')
  assert.deepEqual(
    (await host.postBot('send', { sessionId: chief.id, requestId: threwReqId, text: 'throw flush', images: [imgThrow] })).body,
    { ok: true, value: true },
  )
  assert.equal(promptCalls, 3)
})

const FAKE_ACP_FIXTURE = fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url))

test('Issue #3035: Web DM send racing a real foreground part switch confirms durability on the forwarded replacement part and fails closed if replacement flush fails', async (t) => {
  const forwardedBody = `PART-SWITCH-FORWARD-${randomUUID()}-` + 'f'.repeat(256)
  const host1 = await createRealDshWebHost(t, { holdStreamFor: forwardedBody.slice(0, 24) })
  const state1 = await host1.postBot('state', {})
  const chief = state1.body.value.bots.find(b => b.id === state1.body.value.mainBotId)
  assert.ok(chief)
  const originalSid = chief.sessionId

  // Trigger a real foreground part switch right after `sendUser` resolves `originalSid`
  // so `prompt()` lands on the now-past `originalSid` and `parts.js` pre-step intercepts it,
  // calls `forward()` onto the replacement part, and ends the old step via `takeOverStep`
  // without writing `user/message` to `originalSid`.
  let replacementSid
  const origEnsure = host1.rt.ensureCapabilities.bind(host1.rt)
  let switchedOnce = false
  host1.rt.ensureCapabilities = async (sid, ...rest) => {
    await origEnsure(sid, ...rest)
    if (!switchedOnce && sid === originalSid) {
      switchedOnce = true
      const moved = await host1.rt.recoverNewPart(chief.id, originalSid, { manual: true, clean: true })
      replacementSid = moved.sessionId
      assert.ok(replacementSid && replacementSid !== originalSid)
      assert.ok(host1.rt.pastOwners.has(originalSid), 'original part must be recorded in pastOwners')
    }
  }

  // Omit `requestId` just like the first-party Web composer.
  const sent = await host1.postBot('send', {
    sessionId: chief.id,
    text: forwardedBody,
  })
  assert.equal(sent.status, 200)
  assert.deepEqual(sent.body, { ok: true, value: true })
  assert.ok(replacementSid && replacementSid !== originalSid)

  // Confirm `parts.js` really intercepted and took over the old part (no `user/message` on S1).
  const oldSession = host1.root.sessions.get(originalSid)
  const oldUserMatches = (oldSession?.snapshotEvents?.() ?? []).filter(
    ev => ev?.type === 'user/message' && textOf(ev.data) === forwardedBody,
  )
  assert.equal(oldUserMatches.length, 0, 'stale pre-switch part must not have user/message after takeOverStep')

  // Capture disk immediately after HTTP 200 and verify durability on the replacement part after restart.
  const crashDir = host1.snapshotCrashDisk()
  const host2 = await createRealDshWebHost(t, { baseDir: crashDir })
  const state2 = await host2.postBot('state', {})
  const chief2 = state2.body.value.bots.find(b => b.id === chief.id)
  assert.equal(chief2.sessionId, replacementSid)
  const evidence = await host2.rt.readSessionEvidence(replacementSid)
  assert.equal(evidence.status, 'ok')
  const hasOnReplacement = evidence.events.some(
    ev => (ev?.type === 'user/message' && textOf(ev.data) === forwardedBody)
      || (ev?.type === 'agent/inbox/spliced'
        && Array.isArray(ev.data?.inserted)
        && ev.data.inserted.some(msg => textOf(msg) === forwardedBody)),
  )
  assert.equal(hasOnReplacement, true, 'forwarded Web DM must survive immediate crash-restart on replacement part')

  // Fail-closed check: if the replacement part's flush fails, send must still return bot/unavailable
  // with requestId, and retrying with that requestId once flush recovers succeeds without duplicating.
  host1.holdGate.resolve()
  const { agent: currentAgent } = await host1.root.sessionController.resolveAgent(replacementSid)
  await settle(() => currentAgent.status === 'idle', 5000, 'replacement part did not settle')

  const secondOldSid = replacementSid
  let thirdSid
  const origEnsure2 = origEnsure
  let switchedSecond = false
  host1.rt.ensureCapabilities = async (sid, ...rest) => {
    await origEnsure2(sid, ...rest)
    if (!switchedSecond && sid === secondOldSid) {
      switchedSecond = true
      const moved = await host1.rt.recoverNewPart(chief.id, secondOldSid, { manual: true, clean: true })
      thirdSid = moved.sessionId
    }
  }
  const origFlush = host1.root.sessions.flush.bind(host1.root.sessions)
  let failReplacementFlush = true
  host1.root.sessions.flush = async (session) => {
    if (failReplacementFlush && session.id === thirdSid) return false
    return origFlush(session)
  }

  const failClosedBody = `PART-SWITCH-FAILCLOSED-${randomUUID()}`
  const failRes = await host1.postBot('send', { sessionId: chief.id, text: failClosedBody })
  assert.equal(failRes.body.ok, false)
  assert.equal(failRes.body.error.code, 'bot/unavailable')
  const retryReqId = failRes.body.error.details.requestId
  assert.ok(typeof retryReqId === 'string' && retryReqId.length > 0)
  assert.ok(thirdSid && thirdSid !== secondOldSid)

  failReplacementFlush = false
  const retryRes = await host1.postBot('send', {
    sessionId: chief.id,
    requestId: retryReqId,
    text: failClosedBody,
  })
  assert.deepEqual(retryRes.body, { ok: true, value: true })
  const thirdEvents = await readAllHistoryEvents(host1, thirdSid)
  assert.equal(
    thirdEvents.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === failClosedBody).length,
    1,
    'retrying after replacement flush recovery must deliver the forwarded message exactly once',
  )
})

test('Issue #3035: Web DM send that itself triggers a real folder part-switch confirms durability and survives crash-restart on the new part', async (t) => {
  const switchBody = `TRIGGER-FOLDER-SWITCH-${randomUUID()}-` + 's'.repeat(256)
  const host1 = await createRealDshWebHost(t, { holdStreamFor: switchBody.slice(0, 24) })
  const state1 = await host1.postBot('state', {})
  const chief = state1.body.value.bots.find(b => b.id === state1.body.value.mainBotId)
  assert.ok(chief)
  const originalSid = chief.sessionId

  // Resolve the initial session so its header.cwd is anchored in teamDir, then update
  // the Bot's workDir to a fresh directory so the incoming Web DM send itself triggers
  // `folderMove` -> `switchBeforeStep` -> `moveOn` -> `forward()` onto a new part.
  await host1.root.sessionController.resolveAgent(originalSid)
  const nextWorkDir = join(host1.baseDir, 'switched-workdir')
  mkdirSync(nextWorkDir, { recursive: true })
  host1.rt.botOf(chief.id).workDir = nextWorkDir
  await host1.rt.save()

  // Defer confirmSessionFlushed on the first call until the switch has moved the Bot onto
  // its replacement part and removed the carried message from the old part's inbox,
  // exercising the exact post-forward confirmation race end-to-end.
  const origConfirm = host1.rt.confirmSessionFlushed
  let waitedForMove = false
  host1.rt.confirmSessionFlushed = async (sid, reqId) => {
    if (!waitedForMove && sid === originalSid) {
      waitedForMove = true
      await settle(
        () => host1.rt.chatOf(chief.id) !== originalSid && !host1.rt.isSwitchingPart(originalSid),
        5000,
        'send did not trigger real folder part-switch onto a new part',
      )
    }
    return origConfirm(sid, reqId)
  }

  const sent = await host1.postBot('send', {
    sessionId: chief.id,
    text: switchBody,
  })
  host1.rt.confirmSessionFlushed = origConfirm
  assert.equal(sent.status, 200)
  assert.deepEqual(sent.body, { ok: true, value: true })

  const replacementSid = host1.rt.chatOf(chief.id)
  assert.notEqual(replacementSid, originalSid, 'send must have switched the Bot to a brand-new replacement part')

  // Verify the original part never logged user/message for switchBody.
  const oldEvidence = await host1.rt.readSessionEvidence(originalSid)
  assert.equal(oldEvidence.status, 'ok')
  assert.equal(
    oldEvidence.events.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === switchBody).length,
    0,
    'pre-switch part must not contain user/message after switchBeforeStep takeover',
  )

  // Immediate crash-restart must recover the prompt on the new replacement part.
  const crashDir = host1.snapshotCrashDisk()
  const host2 = await createRealDshWebHost(t, { baseDir: crashDir })
  const state2 = await host2.postBot('state', {})
  const chief2 = state2.body.value.bots.find(b => b.id === chief.id)
  assert.equal(chief2.sessionId, replacementSid)
  const newEvents = await readAllHistoryEvents(host2, replacementSid)
  const newMatches = newEvents.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === switchBody)
  if (newMatches.length === 0) {
    const newEvidence = await host2.rt.readSessionEvidence(replacementSid)
    assert.equal(newEvidence.status, 'ok')
    assert.ok(
      newEvidence.events.some(
        ev => ev?.type === 'agent/inbox/spliced'
          && Array.isArray(ev.data?.inserted)
          && ev.data.inserted.some(msg => textOf(msg) === switchBody),
      ),
      'switched Web DM must be durably persisted on the new replacement part on disk',
    )
  } else {
    assert.equal(newMatches.length, 1)
  }
})

test('Issue #3035: local-agent route Bot confirms Web DM durability cleanly without hanging or false-failing', async (t) => {
  const host1 = await createRealDshWebHost(t)
  const added = await host1.postBot('local-agent-add', {
    name: 'Fake ACP Durability',
    command: process.execPath,
    args: [FAKE_ACP_FIXTURE],
  })
  assert.equal(added.status, 200)
  assert.equal(added.body.ok, true)
  const route = added.body.value.route
  assert.ok(typeof route === 'string' && route.startsWith('local-acp-'))

  const created = await host1.postBot('create-bot', {
    name: 'LocalCliBot',
    role: 'CLI Worker',
    model: `${route}/default`,
  })
  assert.equal(created.status, 200)
  assert.equal(created.body.ok, true)
  const cliBot = created.body.value
  const initialSid = cliBot?.sessionId ?? cliBot?.id
  assert.ok(cliBot?.id && initialSid)

  // Ensure the Bot's active session is already bound to the local-agent route so the
  // durability test exercises the direct local-agent prompt -> flush path (no engine switch).
  await host1.root.sessionController.selectModel({ sessionId: initialSid, provider: route, model: 'default' })

  const promptBody = `LOCAL-AGENT-DM-${randomUUID()}`
  const requestId = `local-agent-req-${randomUUID()}`
  const sent = await host1.postBot('send', {
    sessionId: cliBot.id,
    requestId,
    text: promptBody,
  })
  assert.equal(sent.status, 200)
  assert.deepEqual(sent.body, { ok: true, value: true })

  // Capture disk immediately after HTTP 200 and verify the prompt survives restart.
  const activeSid = host1.rt.chatOf(cliBot.id)
  assert.equal(activeSid, initialSid, 'local-agent route Bot should stay on its local-agent session')
  const crashDir = host1.snapshotCrashDisk()
  const host2 = await createRealDshWebHost(t, { baseDir: crashDir })
  const state2 = await host2.postBot('state', {})
  const cliBot2 = state2.body.value.bots.find(b => b.id === cliBot.id)
  assert.equal(cliBot2.sessionId, activeSid)
  const evidence = await host2.rt.readSessionEvidence(cliBot2.sessionId)
  assert.equal(evidence.status, 'ok')
  const persisted = evidence.events.some(
    ev => (ev?.type === 'user/message' && ev.data?.source?.rpcId === requestId && textOf(ev.data) === promptBody)
      || (ev?.type === 'agent/inbox/spliced'
        && Array.isArray(ev.data?.inserted)
        && ev.data.inserted.some(msg => msg?.source?.rpcId === requestId && textOf(msg) === promptBody)),
  )
  assert.equal(persisted, true, 'local-agent route Bot Web DM must be durably persisted on disk before HTTP 200')

  // Wait for the local ACP turn to answer and settle cleanly before teardown.
  const { agent: cliAgent } = await host1.root.sessionController.resolveAgent(activeSid)
  await settle(
    () => (cliAgent.session?.snapshotEvents?.() ?? []).some(ev => ev?.type === 'assistant/message'),
    5000,
    'local-agent turn did not produce an assistant message',
  )
  await settle(() => cliAgent.status === 'idle', 5000, 'local-agent turn did not finish cleanly')
  // Confirm the real fake-acp local agent actually answered (not a fallback model).
  const cliHistory = await readAllHistoryEvents(host1, activeSid)
  assert.ok(
    cliHistory.some(ev => ev?.type === 'assistant/message' && textOf(ev.data?.message ?? ev.data).includes('ok: ')),
    `local-agent route Bot must have executed the turn through the real ACP local agent, got ${JSON.stringify(cliHistory.map(ev => ({ type: ev?.type, data: ev?.data })))}`,
  )

  // Retrying the same requestId after restart deduplicates cleanly without hanging.
  const retry = await host2.postBot('send', {
    sessionId: cliBot2.id,
    requestId,
    text: promptBody,
  })
  assert.deepEqual(retry.body, { ok: true, value: true })
})

test('Issue #3035: mid-read live switch in observeSession never confirms Web DM durable before replacement flush completes (and fails closed if flush fails)', async (t) => {
  const host1 = await createRealDshWebHost(t)
  const state1 = await host1.postBot('state', {})
  const chief = state1.body.value.bots.find(b => b.id === state1.body.value.mainBotId)
  assert.ok(chief)

  // Helper that triggers a real foreground part switch to a genuinely COLD replacement
  // session (`live: false`), intercepts DSH `sessionPersistence.stat(replacementSid)` so
  // `parts.js forward()` attaches the replacement and writes the forwarded message into
  // live memory (unflushed!) mid-`readSessionEvidence()`, and holds/fails replacement flush.
  const runMidReadLiveInterleaving = async ({ bodyText, failFlush }) => {
    const oldSid = host1.rt.chatOf(chief.id)
    let replacementSid
    let switched = false

    const origEnsure = host1.rt.ensureCapabilities.bind(host1.rt)
    const origStat = host1.root.sessionPersistence.stat.bind(host1.root.sessionPersistence)
    const origFlush = host1.root.sessions.flush.bind(host1.root.sessions)
    const origReadEvidence = host1.rt.readSessionEvidence

    const statEntered = Promise.withResolvers()
    const releaseStat = Promise.withResolvers()
    const forwardFlushHit = Promise.withResolvers()
    const releaseFlush = Promise.withResolvers()
    let statIntercepted = false
    let inReadSessionEvidence = false
    let replacementReady = false
    let flushCallCount = 0
    const observedEvidenceMeta = []

    host1.rt.readSessionEvidence = async (sid, sig, opts) => {
      const tracking = replacementReady && sid === replacementSid
      if (tracking) inReadSessionEvidence = true
      try {
        const res = await origReadEvidence(sid, sig, opts)
        if (tracking) observedEvidenceMeta.push({ status: res?.status, persisted: res?.persisted, source: res?.source })
        return res
      } finally {
        if (tracking) inReadSessionEvidence = false
      }
    }

    // Hold `ensureCapabilities(replacementSid)` inside `parts.js forward()` until
    // `tryConfirmReplacements` has entered `sessionPersistence.stat(replacementSid)`
    // while `replacementSid` is strictly cold (`live: false`).
    host1.rt.ensureCapabilities = async (sid, ...rest) => {
      if (replacementReady && sid === replacementSid) {
        await statEntered.promise
      }
      await origEnsure(sid, ...rest)
      if (!switched && sid === oldSid) {
        switched = true
        const moved = await host1.rt.recoverNewPart(chief.id, oldSid, { manual: true, clean: true })
        replacementSid = moved.sessionId
        assert.ok(replacementSid && replacementSid !== oldSid)
        // Ensure the replacement session is persisted on disk yet strictly COLD (`live: false`)
        // before `tryConfirmReplacements` reads it.
        const replAgent = await host1.rt.resolveAgent(replacementSid)
        await origFlush(replAgent.session)
        await host1.rt.evictIdleSessions({ forceIds: [replacementSid], allowFollowed: true, idleUnloadMs: 0 })
        assert.equal(host1.root.sessions.get(replacementSid), undefined, 'replacement must start cold (live: false)')
        replacementReady = true
      }
    }

    host1.root.sessionPersistence.stat = async (sid, opts) => {
      if (replacementReady && sid === replacementSid && inReadSessionEvidence && !statIntercepted) {
        statIntercepted = true
        assert.equal(host1.root.sessions.get(replacementSid), undefined, 'replacement must still be cold when stat begins')
        statEntered.resolve()
        await releaseStat.promise
      }
      return origStat(sid, opts)
    }

    host1.root.sessions.flush = async (session) => {
      if (replacementReady && session.id === replacementSid) {
        flushCallCount += 1
        if (flushCallCount === 1) {
          // `parts.js forward()` has now attached `replacementSid` and enqueued the
          // forwarded message into live RAM, BEFORE disk flush completes!
          assert.ok(host1.root.sessions.get(replacementSid) !== undefined, 'replacement must now be live in memory')
          forwardFlushHit.resolve()
          releaseStat.resolve()
        }
        await releaseFlush.promise
        if (failFlush) return false
        return origFlush(session)
      }
      return origFlush(session)
    }

    let sendSettled = false
    const sendPromise = host1.postBot('send', {
      sessionId: chief.id,
      text: bodyText,
    }).finally(() => { sendSettled = true })

    try {
      await forwardFlushHit.promise
      // Wait for `observeSession` (which switched to live!) and `tryConfirmReplacements` to
      // process the unflushed live events. `channel.js` MUST NOT return HTTP 200 yet!
      await settle(
        () => observedEvidenceMeta.some(m => m.status === 'ok' && m.persisted === false && m.source === 'live'),
        5000,
        () => `expected readSessionEvidence to observe live-switched source, got ${JSON.stringify(observedEvidenceMeta)}`,
      )
      await delay(50)
      assert.equal(sendSettled, false, 'Web DM send must NOT ack HTTP 200 while replacement flush is still pending')

      releaseFlush.resolve()
      const res = await sendPromise
      return { res, replacementSid, flushCallCount }
    } finally {
      statEntered.resolve()
      releaseStat.resolve()
      releaseFlush.resolve()
      host1.rt.ensureCapabilities = origEnsure
      host1.root.sessionPersistence.stat = origStat
      host1.root.sessions.flush = origFlush
      host1.rt.readSessionEvidence = origReadEvidence
    }
  }

  // Case 1: flush is delayed mid-read, then succeeds -> HTTP 200 returns ONLY after flush completes,
  // and crash-restart immediately recovers the message on disk.
  const okBody = `MID-READ-LIVE-OK-${randomUUID()}`
  const okRun = await runMidReadLiveInterleaving({ bodyText: okBody, failFlush: false })
  assert.equal(okRun.res.status, 200)
  assert.deepEqual(okRun.res.body, { ok: true, value: true })
  assert.ok(okRun.flushCallCount >= 2, 'confirmSessionFlushed must explicitly verify flush on the live-switched replacement')

  const crashDir = host1.snapshotCrashDisk()
  const host2 = await createRealDshWebHost(t, { baseDir: crashDir })
  const persisted = await host2.rt.readSessionEvidence(okRun.replacementSid, undefined, { preferPersisted: true })
  assert.equal(persisted.status, 'ok')
  assert.equal(persisted.persisted, true)
  assert.ok(
    persisted.events.some(
      ev => (ev?.type === 'user/message' && textOf(ev.data) === okBody)
        || (ev?.type === 'agent/inbox/spliced'
          && Array.isArray(ev.data?.inserted)
          && ev.data.inserted.some(msg => textOf(msg) === okBody)),
    ),
    'confirmed replacement message must be durably on disk after crash-restart',
  )

  // Wait for the replacement turn to finish cleanly before Case 2.
  const { agent: repl1 } = await host1.root.sessionController.resolveAgent(okRun.replacementSid)
  await settle(() => repl1.status === 'idle', 5000, 'replacement turn 1 did not settle')

  // Case 2: same mid-read live switch, but replacement flush FAILS -> must fail closed with
  // bot/unavailable (never HTTP 200!), and retrying once flush recovers succeeds without duplicating.
  const failBody = `MID-READ-LIVE-FAIL-${randomUUID()}`
  const failRun = await runMidReadLiveInterleaving({ bodyText: failBody, failFlush: true })
  assert.equal(failRun.res.status, 200)
  assert.equal(failRun.res.body.ok, false, 'failed replacement flush after mid-read live switch must fail closed')
  assert.equal(failRun.res.body.error.code, 'bot/unavailable')
  const retryReqId = failRun.res.body.error.details.requestId
  assert.ok(typeof retryReqId === 'string' && retryReqId.length > 0)

  const retryRes = await host1.postBot('send', {
    sessionId: chief.id,
    requestId: retryReqId,
    text: failBody,
  })
  assert.deepEqual(retryRes.body, { ok: true, value: true })
  const eventsAfterRetry = await readAllHistoryEvents(host1, failRun.replacementSid)
  assert.equal(
    eventsAfterRetry.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === failBody).length,
    1,
    'retry after flush recovery must deliver the message exactly once',
  )
})

test('Issue #3035: findAdmittedForSend cold path never marks a mid-read live-switched unflushed event as durable', async (t) => {
  const host = await createRealDshWebHost(t, { holdStreamFor: 'HOLD-FIND-ADMITTED-' })
  const state = await host.postBot('state', {})
  const chief = state.body.value.bots.find(b => b.id === state.body.value.mainBotId)
  assert.ok(chief)
  const coldSid = chief.sessionId

  // Materialize `coldSid` on disk, then unload it via the real session pool so it starts strictly cold (`live: false`).
  const initAgent = await host.rt.resolveAgent(coldSid)
  await host.root.sessions.flush(initAgent.session)
  await host.rt.evictIdleSessions({ forceIds: [coldSid], allowFollowed: true, idleUnloadMs: 0 })
  assert.equal(host.root.sessions.get(coldSid), undefined)

  const reqId = `cold-mid-read-req-${randomUUID()}`
  const msgBody = `HOLD-FIND-ADMITTED-${randomUUID()}`

  const origStat = host.root.sessionPersistence.stat.bind(host.root.sessionPersistence)
  const origFlush = host.root.sessions.flush.bind(host.root.sessions)
  const origPrompt = host.root.sessionController.prompt.bind(host.root.sessionController)
  let promptCalls = 0
  let failFlush = true
  let injectedDuringStat = false

  host.root.sessionController.prompt = async (req, sig) => {
    promptCalls += 1
    return origPrompt(req, sig)
  }
  host.root.sessions.flush = async (session) => {
    if (failFlush && session.id === coldSid) return false
    return origFlush(session)
  }
  host.root.sessionPersistence.stat = async (sid, opts) => {
    const res = await origStat(sid, opts)
    if (sid === coldSid && !injectedDuringStat) {
      injectedDuringStat = true
      // Mid-`readSessionEvidence()`, attach `coldSid` and write `reqId` into live RAM
      // WITHOUT flushing to disk (flush is failing!). DSH `observeSession` will see
      // `attachedDuringStat` and return `{ source: 'live', events: [..., msg] }`.
      const { agent } = await host.root.sessionController.resolveAgent(coldSid)
      agent.followup(createUserMessage({
        content: [{ type: 'text', text: msgBody }],
        source: { kind: 'user', rpcId: reqId },
      }))
    }
    return res
  }

  try {
    // 1) Direct `findAdmittedForSend` must report admitted=true (preventing duplicate prompt)
    //    AND durable=false (refusing to treat the live-switched snapshot as persisted disk).
    const admitted = await host.rt.findAdmittedForSend({
      ref: chief.id,
      sessionId: coldSid,
      requestId: reqId,
      callerSupplied: true,
    })
    assert.equal(injectedDuringStat, true)
    assert.equal(admitted.admitted, true)
    assert.equal(admitted.sessionId, coldSid)
    assert.equal(admitted.durable, false, 'mid-read live-switched evidence must NEVER be marked durable=true')

    // 2) Sending via Web DM with that requestId while flush fails must NOT re-prompt DSH
    //    and MUST fail closed with bot/unavailable (never HTTP 200).
    const failRes = await host.postBot('send', {
      sessionId: chief.id,
      requestId: reqId,
      text: msgBody,
    })
    assert.equal(promptCalls, 0, 'already-admitted requestId must not trigger a duplicate DSH prompt')
    assert.equal(failRes.body.ok, false)
    assert.equal(failRes.body.error.code, 'bot/unavailable')
    assert.equal(failRes.body.error.details.requestId, reqId)

    // 3) Once flush recovers, retrying confirms durability and survives immediate crash-restart.
    failFlush = false
    const okRes = await host.postBot('send', {
      sessionId: chief.id,
      requestId: reqId,
      text: msgBody,
    })
    assert.equal(promptCalls, 0)
    assert.deepEqual(okRes.body, { ok: true, value: true })
  } finally {
    host.root.sessionPersistence.stat = origStat
    host.root.sessions.flush = origFlush
    host.root.sessionController.prompt = origPrompt
  }

  const crashDir = host.snapshotCrashDisk()
  const host2 = await createRealDshWebHost(t, { baseDir: crashDir })
  const disk = await host2.rt.readSessionEvidence(coldSid, undefined, { preferPersisted: true })
  assert.equal(disk.status, 'ok')
  assert.equal(disk.persisted, true)
  assert.ok(
    disk.events.some(
      ev => (ev?.type === 'user/message' && ev.data?.source?.rpcId === reqId)
        || (ev?.type === 'agent/inbox/spliced'
          && Array.isArray(ev.data?.inserted)
          && ev.data.inserted.some(msg => msg?.source?.rpcId === reqId)),
    ),
    'confirmed message must survive immediate crash-restart on disk',
  )
})

test('Issue #3078: Web DM send must not ack on a retired part whose flush raced the part-switch commit (post-flush supersession re-check)', async (t) => {
  // Reproduces GPT-6.2 Sol's Path A: the old part's confirm-flush STARTS while the
  // message sits unconsumed in its inbox, a real part switch COMMITS mid-flush, and
  // the flush then completes while the forward onto the replacement part is still
  // pending (its own flush blocked). The send must NOT return HTTP 200 until the
  // replacement part durably holds the message, and must fail closed when the
  // replacement flush keeps failing.
  const host1 = await createRealDshWebHost(t)
  const state1 = await host1.postBot('state', {})
  const chief = state1.body.value.bots.find(b => b.id === state1.body.value.mainBotId)
  assert.ok(chief)

  const evidenceIn = (session, requestId) => (session?.snapshotEvents?.() ?? []).some(
    ev => (ev?.type === 'user/message' && (ev.data?.source?.rpcId === requestId || ev.data?.message?.source?.rpcId === requestId))
      || (ev?.type === 'agent/inbox/spliced'
        && Array.isArray(ev.data?.inserted)
        && ev.data.inserted.some(msg => msg?.source?.rpcId === requestId)),
  )

  const runPostFlushSwitchRace = async ({ bodyText, failFlush }) => {
    const oldSid = host1.rt.chatOf(chief.id)
    const requestId = `post-flush-switch-${randomUUID()}`

    // Warm the part up with a fully settled ordinary turn so every one-time
    // initialization flush on the old part already happened before the gates arm.
    const warm = await host1.postBot('send', {
      sessionId: chief.id,
      requestId: `warm-${randomUUID()}`,
      text: `warmup ${randomUUID()}`,
    })
    assert.deepEqual(warm.body, { ok: true, value: true })
    {
      const { agent } = await host1.root.sessionController.resolveAgent(oldSid)
      await settle(() => agent.status === 'idle', 5000, 'warmup turn did not settle')
    }

    const createEntered = Promise.withResolvers()
    const releaseCreate = Promise.withResolvers()
    const releaseOldFlush = Promise.withResolvers()
    const releaseNewFlush = Promise.withResolvers()
    let oldFlushInFlight = false
    let oldGateReleased = false
    let newFlushInFlight = false
    let failActive = failFlush
    let replacementSid

    const origCreateSession = host1.rt.createSession.bind(host1.rt)
    const origFlush = host1.root.sessions.flush.bind(host1.root.sessions)

    host1.rt.createSession = async (...args) => {
      const created = await origCreateSession(...args)
      if (replacementSid === undefined) {
        replacementSid = typeof created === 'string' ? created : created?.sessionId ?? created?.id
        createEntered.resolve()
        await releaseCreate.promise
      }
      return created
    }
    host1.root.sessions.flush = async (session) => {
      // The evidence-shaped gates intercept ONLY flushes that already carry the raced
      // prompt in their snapshot, so initialization flushes of either part pass through.
      if (session?.id === oldSid && !oldGateReleased && evidenceIn(session, requestId)) {
        oldFlushInFlight = true
        await releaseOldFlush.promise
        return origFlush(session)
      }
      if (replacementSid !== undefined && session?.id === replacementSid && evidenceIn(session, requestId)) {
        if (failActive) return false
        if (failFlush) return origFlush(session)
        newFlushInFlight = true
        await releaseNewFlush.promise
      }
      return origFlush(session)
    }

    let sendSettled = false
    let sendPromise
    try {
      // Start a real clean part switch; `moveOn` parks inside its createSession call.
      const switchPromise = host1.rt.recoverNewPart(chief.id, oldSid, { manual: true, clean: true })
        .then(result => ({ result }), error => ({ error }))
      await createEntered.promise

      // The Web DM send now races the in-flight switch: its prompt lands in the old
      // part's inbox (the turn start is latched behind the switch maintenance) and
      // its confirm-flush is gated so the part switch commits mid-flush.
      sendPromise = host1.postBot('send', {
        sessionId: chief.id,
        requestId,
        text: bodyText,
      }).finally(() => { sendSettled = true })

      await settle(
        () => evidenceIn(host1.root.sessions.get(oldSid), requestId),
        5000,
        'raced prompt never reached the old part inbox',
      )

      // Let the switch commit: the old part is retired (pastOwners records it) while
      // the confirm-flush is still awaiting the slow disk.
      releaseCreate.resolve()
      await settle(
        () => host1.rt.pastOwners.has(oldSid) && oldFlushInFlight,
        5000,
        () => `part switch did not commit while the old-part confirm-flush was in flight (past=${host1.rt.pastOwners.has(oldSid)} flush=${oldFlushInFlight})`,
      )

      // The confirm-flush now resolves with the part already retired and the message
      // still stranded unconsumed in the old part's inbox (the forward's own flush is
      // still blocked, so the splice-out that hands it on cannot have happened).
      oldGateReleased = true
      releaseOldFlush.resolve()
      if (failFlush) {
        // The replacement flush keeps failing: the confirmation must fail closed,
        // which settles fast with bot/unavailable — the response itself is asserted
        // by the caller; here we only make sure the forward actually ran so the
        // failure is exercised end to end.
        await settle(() => host1.root.sessions.get(replacementSid) !== undefined, 5000, 'forward never attached the replacement part')
      } else {
        await settle(() => newFlushInFlight, 5000, 'forward onto the replacement part never reached its flush')
        await delay(150)
        assert.equal(
          sendSettled,
          false,
          'Web DM send must NOT ack HTTP 200 while the replacement part has not durably flushed the forwarded message',
        )
      }

      // Only now may the replacement part's flush complete; the confirmation has to
      // ack through it, never through the retired part's stranded inbox evidence.
      releaseNewFlush.resolve()
      const res = await sendPromise
      const settledSwitch = await switchPromise
      assert.equal(settledSwitch.error, undefined, `part switch failed: ${settledSwitch.error ?? ''}`)
      return {
        res,
        replacementSid,
        requestId,
        oldSid,
        unfail: () => { failActive = false },
      }
    } finally {
      releaseCreate.resolve()
      releaseOldFlush.resolve()
      releaseNewFlush.resolve()
      failActive = false
      host1.rt.createSession = origCreateSession
      host1.root.sessions.flush = origFlush
      if (sendPromise !== undefined) await sendPromise.catch(() => {})
    }
  }

  // Case 1: replacement flush is delayed, then succeeds — HTTP 200 only after that flush,
  // and the message survives an immediate crash-restart on the replacement part.
  const okBody = `POST-FLUSH-SWITCH-OK-${randomUUID()}`
  const okRun = await runPostFlushSwitchRace({ bodyText: okBody, failFlush: false })
  assert.equal(okRun.res.status, 200)
  assert.deepEqual(okRun.res.body, { ok: true, value: true })
  assert.ok(okRun.replacementSid && okRun.replacementSid !== okRun.oldSid)

  const oldEvidence = await host1.rt.readSessionEvidence(okRun.oldSid, undefined, { preferPersisted: true })
  if (oldEvidence.status === 'ok') {
    assert.equal(
      oldEvidence.events.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === okBody).length,
      0,
      'raced prompt must never log user/message on the retired part',
    )
  }

  const crashDir = host1.snapshotCrashDisk()
  const host2 = await createRealDshWebHost(t, { baseDir: crashDir })
  const persisted = await host2.rt.readSessionEvidence(okRun.replacementSid, undefined, { preferPersisted: true })
  assert.equal(persisted.status, 'ok')
  assert.equal(persisted.persisted, true)
  assert.ok(
    persisted.events.some(
      ev => (ev?.type === 'user/message' && textOf(ev.data) === okBody)
        || (ev?.type === 'agent/inbox/spliced'
          && Array.isArray(ev.data?.inserted)
          && ev.data.inserted.some(msg => textOf(msg) === okBody)),
    ),
    'confirmed replacement-part message must be durable on disk after crash-restart',
  )

  {
    const { agent } = await host1.root.sessionController.resolveAgent(host1.rt.chatOf(chief.id))
    await settle(() => agent.status === 'idle', 5000, 'replacement turn did not settle before case 2')
  }

  // Case 2: the replacement part's flush keeps failing — the send MUST fail closed
  // with bot/unavailable (never HTTP 200), and once flush recovers the retry confirms
  // without duplicating the prompt.
  const failBody = `POST-FLUSH-SWITCH-FAIL-${randomUUID()}`
  const failRun = await runPostFlushSwitchRace({ bodyText: failBody, failFlush: true })
  assert.equal(failRun.res.status, 200)
  assert.equal(failRun.res.body.ok, false, 'failed replacement flush after a mid-flush part-switch commit must fail closed')
  assert.equal(failRun.res.body.error.code, 'bot/unavailable')
  assert.equal(failRun.res.body.error.details.requestId, failRun.requestId)

  failRun.unfail()
  const retryRes = await host1.postBot('send', {
    sessionId: chief.id,
    requestId: failRun.requestId,
    text: failBody,
  })
  assert.deepEqual(retryRes.body, { ok: true, value: true })
  await settle(() => {
    const fresh = host1.root.sessions.get(failRun.replacementSid)
    if (typeof fresh?.snapshotEvents !== 'function') return false
    return fresh.snapshotEvents().filter(ev => ev?.type === 'user/message' && textOf(ev.data) === failBody).length === 1
  }, 5000, 'retry after replacement flush recovery must deliver the forwarded message exactly once')
})

test('Issue #3078: findAdmittedForSend cold retry never marks a retired part with only unconsumed inbox evidence as durable', async (t) => {
  // Reproduces GPT-6.2 Sol's Path B: after a crash restart, the only persisted copy of
  // the message is a pending inbox entry on a RETIRED part (never forwarded, never
  // started as user/message there). Retrying with the same requestId must NOT report
  // durable: true — while a real user/message recorded on a retired part's transcript
  // stays durable evidence by design.
  const host1 = await createRealDshWebHost(t)
  const state1 = await host1.postBot('state', {})
  const chief = state1.body.value.bots.find(b => b.id === state1.body.value.mainBotId)
  assert.ok(chief)
  const oldSid = chief.sessionId

  // A settled ordinary turn: its append-only user/message belongs to this part's
  // transcript forever, switch or not.
  const startedRequestId = `started-req-${randomUUID()}`
  const startedBody = `STARTED-TURN-${randomUUID()}`
  const started = await host1.postBot('send', {
    sessionId: chief.id,
    requestId: startedRequestId,
    text: startedBody,
  })
  assert.deepEqual(started.body, { ok: true, value: true })
  {
    const { agent } = await host1.root.sessionController.resolveAgent(oldSid)
    await settle(() => agent.status === 'idle', 5000, 'started turn did not settle')
  }

  // A real clean part switch retires the part with nothing pending in its inbox.
  const moved = await host1.rt.recoverNewPart(chief.id, oldSid, { manual: true, clean: true })
  const replacementSid = moved.sessionId
  assert.ok(replacementSid && replacementSid !== oldSid)
  assert.ok(host1.rt.pastOwners.has(oldSid), 'switched-away part must be recorded in pastOwners')

  // Simulate the stranded-inbox state a failed handoff leaves behind (GPT-6.2 Sol's
  // Path B premise): a message whose only durable copy is a pending inbox entry on
  // the retired part, unknown to the replacement part.
  const strandedRequestId = `stranded-req-${randomUUID()}`
  const strandedBody = `STRANDED-INBOX-${randomUUID()}`
  const { agent: oldAgent } = await host1.root.sessionController.resolveAgent(oldSid)
  oldAgent.inbox.append('next-turn', createUserMessage({
    content: [{ type: 'text', text: strandedBody }],
    source: { kind: 'user', rpcId: strandedRequestId },
  }))
  assert.equal(await host1.root.sessions.flush(oldAgent.session), true, 'stranded inbox entry must reach the retired part disk log')

  // Fixture truth: the replacement part has no trace of the stranded message, and
  // the retired part carries it only as a pending inbox entry (never user/message).
  const replEvidence = await host1.rt.readSessionEvidence(replacementSid, undefined, { preferPersisted: true })
  assert.equal(replEvidence.events.some(
    ev => ev?.type === 'agent/inbox/spliced' && Array.isArray(ev.data?.inserted)
      && ev.data.inserted.some(msg => msg?.source?.rpcId === strandedRequestId),
  ), false, 'fixture broken: replacement part unexpectedly carries the stranded message')
  const oldCheck = await host1.rt.readSessionEvidence(oldSid)
  assert.equal(oldCheck.status, 'ok')
  assert.equal(oldCheck.events.some(ev => ev?.type === 'user/message' && (ev.data?.source?.rpcId === strandedRequestId || ev.data?.message?.source?.rpcId === strandedRequestId)), false,
    'fixture broken: stranded message must never be a user/message on the retired part')
  assert.equal(oldCheck.events.some(
    ev => ev?.type === 'agent/inbox/spliced' && Array.isArray(ev.data?.inserted)
      && ev.data.inserted.some(msg => msg?.source?.rpcId === strandedRequestId),
  ), true, 'fixture broken: retired part must carry the stranded inbox entry')

  // Immediate crash right after the fixture is durable, then a cold host restart.
  const crashDir = host1.snapshotCrashDisk()
  const host2 = await createRealDshWebHost(t, { baseDir: crashDir })
  const state2 = await host2.postBot('state', {})
  assert.equal(state2.body.ok, true)
  const coldReplacement = state2.body.value.bots.find(b => b.id === chief.id)?.sessionId
  assert.equal(coldReplacement, replacementSid)

  const coldOldEvidence = await host2.rt.readSessionEvidence(oldSid, undefined, { preferPersisted: true })
  assert.equal(coldOldEvidence.status, 'ok')
  assert.equal(coldOldEvidence.persisted, true)
  assert.equal(coldOldEvidence.events.some(
    ev => ev?.type === 'agent/inbox/spliced' && Array.isArray(ev.data?.inserted)
      && ev.data.inserted.some(msg => msg?.source?.rpcId === strandedRequestId),
  ), true, 'stranded inbox entry must survive the crash on the retired part disk log')

  // Path B core regression: cold retry evidence scan must classify the stranded
  // inbox entry as admitted (so no duplicate prompt is ever sent) but NOT durable.
  const strandedHit = await host2.rt.findAdmittedForSend({
    ref: chief.id,
    sessionId: replacementSid,
    requestId: strandedRequestId,
    callerSupplied: true,
  })
  assert.equal(strandedHit.admitted, true, 'stranded retired-part inbox evidence must still dedupe the retry')
  assert.equal(strandedHit.sessionId, oldSid)
  assert.equal(
    strandedHit.durable,
    false,
    'an unconsumed inbox entry stranded on a retired part must NEVER be reported durable',
  )

  // Contrast: the started turn's user/message on the same retired part IS durable
  // history — the supersession guard must not regress it.
  const startedHit = await host2.rt.findAdmittedForSend({
    ref: chief.id,
    sessionId: replacementSid,
    requestId: startedRequestId,
    callerSupplied: true,
  })
  assert.equal(startedHit.admitted, true)
  assert.equal(startedHit.sessionId, oldSid)
  assert.equal(startedHit.durable, true, 'a user/message transcript entry on a retired part stays durable evidence')

  // Logical-cache parity: a repeat lookup on this cold host takes the noted
  // admission path and must agree (never flip durable back to true).
  const strandedHitAgain = await host2.rt.findAdmittedForSend({
    ref: chief.id,
    sessionId: replacementSid,
    requestId: strandedRequestId,
    callerSupplied: true,
  })
  assert.equal(strandedHitAgain.admitted, true)
  assert.equal(strandedHitAgain.durable, false, 'cached retired-part inbox evidence must never turn durable either')

  // End-to-end on the cold host: retrying the stranded send must fail closed with
  // bot/unavailable instead of acking HTTP 200 on evidence nobody will ever consume.
  const retry = await host2.postBot('send', {
    sessionId: chief.id,
    requestId: strandedRequestId,
    text: strandedBody,
  })
  assert.equal(retry.status, 200)
  assert.equal(retry.body.ok, false, 'cold retry of a stranded retired-part send must fail closed')
  assert.equal(retry.body.error.code, 'bot/unavailable')
  assert.equal(retry.body.error.details.requestId, strandedRequestId)
})

test('Issue #3078: same-host retry with same requestId never acks ok:true from an inbox-only durable cache after part switch retires oldSid', async (t) => {
  // Reproduces Codex R1 P1: confirmSessionFlushed() caches inbox-only evidence as
  // durable while oldSid is still active, then a part switch retires oldSid without
  // delivering the message to replacementSid. A same-host retry with the same requestId
  // must re-check supersession on the cached inbox-only entry and fail closed until
  // replacementSid actually receives & flushes it.
  const host = await createRealDshWebHost(t)
  const state1 = await host.postBot('state', {})
  const chief = state1.body.value.bots.find(b => b.id === state1.body.value.mainBotId)
  assert.ok(chief)
  const oldSid = chief.sessionId
  const reqId = `cached-inbox-retire-${randomUUID()}`
  const body = `CACHED-INBOX-RETIRE-${randomUUID()}`

  // Append an inbox-only message on active oldSid and prove flush BEFORE switch.
  const { agent: oldAgent } = await host.root.sessionController.resolveAgent(oldSid)
  oldAgent.inbox.append('next-turn', createUserMessage({
    content: [{ type: 'text', text: body }],
    source: { kind: 'user', rpcId: reqId },
  }))
  assert.equal(
    await host.rt.confirmSessionFlushed(oldSid, reqId),
    true,
    'inbox-only flush while oldSid is still active caches durable proof on oldSid',
  )
  // Sanity: while oldSid is still active, cache reports durable: true.
  const preSwitch = await host.rt.findAdmittedForSend({ ref: chief.id, sessionId: oldSid, requestId: reqId, callerSupplied: true })
  assert.equal(preSwitch.admitted, true)
  assert.equal(preSwitch.durable, true)

  // Now switch parts while simulating a failed forward() onto the replacement part:
  // once oldSid is committed to pastOwners, reject resolveAgent for the successor so
  // forward() throws and replacementSid never receives reqId.
  const origResolveAgent = host.rt.resolveAgent
  let forwardFailed = false
  host.rt.resolveAgent = async (sid, ...rest) => {
    if (sid !== oldSid && host.rt.pastOwners.has(oldSid)) {
      forwardFailed = true
      throw new Error('simulated forward failure')
    }
    return origResolveAgent.call(host.rt, sid, ...rest)
  }
  try {
    await host.rt.recoverNewPart(chief.id, oldSid, { manual: true, clean: true })
  } catch {}
  assert.equal(forwardFailed, true, 'fixture check: forward onto replacementSid must have been intercepted')
  assert.equal(host.rt.pastOwners.has(oldSid), true, 'fixture check: oldSid must be retired in pastOwners')
  const stateAfter = await host.postBot('state', {})
  const replacementSid = stateAfter.body.value.bots.find(b => b.id === chief.id)?.sessionId
  assert.ok(replacementSid && replacementSid !== oldSid)
  const replEvents = host.root.sessions.get(replacementSid)?.snapshotEvents?.() ?? []
  assert.equal(
    replEvents.some(ev => JSON.stringify(ev).includes(reqId)),
    false,
    'fixture check: replacementSid must not have reqId after simulated forward failure',
  )

  // Same-host retry MUST NOT treat the cached inbox-only oldSid proof as durable!
  // Keep forward() failing while testing the retry so parts.js's background retry
  // timer cannot deliver to replacementSid before the retry fails closed.
  const postSwitch = await host.rt.findAdmittedForSend({ ref: chief.id, sessionId: replacementSid, requestId: reqId, callerSupplied: true })
  assert.equal(postSwitch.admitted, true)
  assert.equal(postSwitch.durable, false, 'cached inbox-only proof on a now-retired part must be downgraded to durable:false')

  let retryFail
  try {
    retryFail = await host.postBot('send', { sessionId: chief.id, requestId: reqId, text: body })
  } finally {
    host.rt.resolveAgent = origResolveAgent
  }
  assert.equal(retryFail.status, 200)
  assert.equal(retryFail.body.ok, false, 'retry with same requestId must fail closed when replacementSid lacks the message')
  assert.equal(retryFail.body.error.code, 'bot/unavailable')
  assert.equal(retryFail.body.error.details.requestId, reqId)

  // Once replacementSid actually receives & flushes reqId, retry succeeds cleanly.
  const { agent: newAgent } = await host.root.sessionController.resolveAgent(replacementSid)
  newAgent.inbox.append('next-turn', createUserMessage({
    content: [{ type: 'text', text: body }],
    source: { kind: 'user', rpcId: reqId },
  }))
  assert.equal(await host.rt.confirmSessionFlushed(replacementSid, reqId), true)
  const retryOk = await host.postBot('send', { sessionId: chief.id, requestId: reqId, text: body })
  assert.deepEqual(retryOk.body, { ok: true, value: true })
})

test('Issue #3078: same-host retry fails closed when part switch commits during the await gap after cached inbox-only lookup', async (t) => {
  // Reproduces Codex R2 P1: findAdmittedForSend() reads an active inbox-only durable
  // proof ({ durable: true, userMessage: false }), then a real part switch commits
  // with failed forward() BEFORE confirmSendDurable() runs. confirmSendDurable() must
  // re-check supersession on inbox-only durability flags instead of short-circuiting.
  const host = await createRealDshWebHost(t)
  const state1 = await host.postBot('state', {})
  const chief = state1.body.value.bots.find(b => b.id === state1.body.value.mainBotId)
  assert.ok(chief)
  const oldSid = chief.sessionId
  const reqId = `await-gap-retire-${randomUUID()}`
  const body = `AWAIT-GAP-RETIRE-${randomUUID()}`

  const { agent: oldAgent } = await host.root.sessionController.resolveAgent(oldSid)
  oldAgent.inbox.append('next-turn', createUserMessage({
    content: [{ type: 'text', text: body }],
    source: { kind: 'user', rpcId: reqId },
  }))
  assert.equal(await host.rt.confirmSessionFlushed(oldSid, reqId), true)

  const origResolveAgent = host.rt.resolveAgent
  const origFindAdmitted = host.rt.findAdmittedForSend
  let forwardFailed = false
  let switchedDuringAwait = false
  host.rt.resolveAgent = async (sid, ...rest) => {
    if (sid !== oldSid && host.rt.pastOwners.has(oldSid)) {
      forwardFailed = true
      throw new Error('simulated forward failure during await gap')
    }
    return origResolveAgent.call(host.rt, sid, ...rest)
  }
  host.rt.findAdmittedForSend = async (args) => {
    // Cache lookup runs while oldSid is still active and returns durable: true (inbox-only).
    const res = await origFindAdmitted(args)
    if (!switchedDuringAwait && args?.requestId === reqId) {
      switchedDuringAwait = true
      assert.equal(res.admitted, true)
      assert.equal(res.durable, true, 'fixture check: lookup must observe active inbox-only durable:true before switch')
      assert.equal(res.userMessage, false, 'fixture check: inbox-only proof must carry userMessage:false')
      try {
        await host.rt.recoverNewPart(chief.id, oldSid, { manual: true, clean: true })
      } catch {}
    }
    return res
  }

  let retryFail
  try {
    retryFail = await host.postBot('send', { sessionId: chief.id, requestId: reqId, text: body })
  } finally {
    host.rt.findAdmittedForSend = origFindAdmitted
    host.rt.resolveAgent = origResolveAgent
  }

  assert.equal(switchedDuringAwait, true)
  assert.equal(forwardFailed, true)
  assert.equal(host.rt.pastOwners.has(oldSid), true)
  assert.equal(retryFail.status, 200)
  assert.equal(retryFail.body.ok, false, 'HTTP retry must fail closed when part switch retired oldSid across the await gap')
  assert.equal(retryFail.body.error.code, 'bot/unavailable')
  assert.equal(retryFail.body.error.details.requestId, reqId)

  const stateAfter = await host.postBot('state', {})
  const replacementSid = stateAfter.body.value.bots.find(b => b.id === chief.id)?.sessionId
  assert.ok(replacementSid && replacementSid !== oldSid)
  const { agent: newAgent } = await host.root.sessionController.resolveAgent(replacementSid)
  newAgent.inbox.append('next-turn', createUserMessage({
    content: [{ type: 'text', text: body }],
    source: { kind: 'user', rpcId: reqId },
  }))
  assert.equal(await host.rt.confirmSessionFlushed(replacementSid, reqId), true)
  const retryOk = await host.postBot('send', { sessionId: chief.id, requestId: reqId, text: body })
  assert.deepEqual(retryOk.body, { ok: true, value: true })
})

test('Issue #3078: HTTP and IM durability guards reject inbox-only proof if part switch commits across the confirmSessionFlushed await boundary', async (t) => {
  // Reproduces Codex R3 P1s:
  // 1) HTTP handler must synchronously re-check supersession right before returning ok(true)
  //    even if a real part switch committed on the microtask hop after confirmSessionFlushed.
  // 2) IM durability check (`isDurableProofStillValid`) rejects retired inbox-only proofs
  //    while accepting append-only user/message proofs.
  const host = await createRealDshWebHost(t)
  const state1 = await host.postBot('state', {})
  const chief = state1.body.value.bots.find(b => b.id === state1.body.value.mainBotId)
  assert.ok(chief)
  const oldSid = chief.sessionId
  const reqId = `post-confirm-retire-${randomUUID()}`
  const body = `POST-CONFIRM-RETIRE-${randomUUID()}`

  const { agent: oldAgent } = await host.root.sessionController.resolveAgent(oldSid)
  oldAgent.inbox.append('next-turn', createUserMessage({
    content: [{ type: 'text', text: body }],
    source: { kind: 'user', rpcId: reqId },
  }))
  assert.equal(host.rt.isDurableProofStillValid(oldSid, reqId, false), true)

  const origResolveAgent = host.rt.resolveAgent
  const origConfirmFlushed = host.rt.confirmSessionFlushed
  let switchedAfterFlush = false
  host.rt.resolveAgent = async (sid, ...rest) => {
    if (sid !== oldSid && host.rt.pastOwners.has(oldSid)) {
      throw new Error('simulated forward failure after flush')
    }
    return origResolveAgent.call(host.rt, sid, ...rest)
  }
  host.rt.confirmSessionFlushed = async (sid, rId) => {
    const ok = await origConfirmFlushed(sid, rId)
    if (!switchedAfterFlush && ok === true && sid === oldSid && rId === reqId) {
      switchedAfterFlush = true
      try {
        await host.rt.recoverNewPart(chief.id, oldSid, { manual: true, clean: true })
      } catch {}
    }
    return ok
  }

  let retryFail
  try {
    retryFail = await host.postBot('send', { sessionId: chief.id, requestId: reqId, text: body })
  } finally {
    host.rt.confirmSessionFlushed = origConfirmFlushed
    host.rt.resolveAgent = origResolveAgent
  }

  assert.equal(switchedAfterFlush, true)
  assert.equal(host.rt.pastOwners.has(oldSid), true)
  assert.equal(retryFail.status, 200)
  assert.equal(retryFail.body.ok, false, 'HTTP retry must fail closed when switch commits after confirmSessionFlushed')
  assert.equal(retryFail.body.error.code, 'bot/unavailable')
  assert.equal(retryFail.body.error.details.requestId, reqId)

  // Synchronous IM proof validator agrees: retired inbox-only proof is false, userMessage proof is true.
  assert.equal(host.rt.isDurableProofStillValid(oldSid, reqId, false), false)
  assert.equal(host.rt.isDurableProofStillValid(oldSid, reqId, true), true)
})
