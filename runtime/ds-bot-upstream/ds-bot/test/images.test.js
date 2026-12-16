import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { install as imagesInstall, assistantAnsweredMessages, formatOffloadedImageBlock, offloadedImageDeliveryHistory, offloadTargets } from '../src/host/images.js'
import { install as servicesInstall } from '../src/host/deepseek-services.js'
import { assembleLlmStream } from '../src/host/models.js'

test('offloadTargets selects live images from prior user and tool messages', () => {
  const events = [
    { type: 'user/message' },
    { type: 'assistant/message' },
    { type: 'tool/result' },
    { type: 'user/message' },
    { type: 'user/message' },
  ]
  const messages = new Map([
    [events[0], { content: [
      { type: 'image', attachment: { attachmentId: 'a' } },
      { type: 'image', offloaded: true, attachment: { attachmentId: 'b' } },
      { type: 'image', attachment: { attachmentId: 'c' } },
    ] }],
    [events[1], { content: [{ type: 'image', attachment: { attachmentId: 'ignored' } }] }],
    [events[2], { content: [{ type: 'image', attachment: { attachmentId: 'd' } }] }],
    [events[3], { content: [{ type: 'text', text: 'no image' }] }],
    [events[4], { content: [{ type: 'image', attachment: { attachmentId: 'new' } }] }],
  ])
  const session = {
    surface: { nodes: [0, 1, 2, 3, 4] },
    eventAt: seq => events[seq],
    deriveEventMessage: event => messages.get(event),
  }

  assert.deepEqual(offloadTargets(session, 4), [
    { seq: 0, imageIndexes: [0, 2] },
    { seq: 2, imageIndexes: [0] },
  ])
})

test('image OCR retries transient TRANSPORT failures instead of caching a 2-minute failure', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-images-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  let calls = 0
  const ctx = {
    on: () => () => {},
    llm: {
      providerRetryPolicy: () => ({ mode: 'normal', maxRetries: 2, retryableCodes: ['TRANSPORT'], initialDelayMs: 1, maxDelayMs: 5, jitterRatio: 0 }),
      resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }),
      async *stream() {
        calls += 1
        if (calls === 1) {
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TRANSPORT', message: 'DeepSeek Messages transport failed' } } }
          return
        }
        yield { type: 'text-delta', index: 0, text: 'Image: Retry banner.' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }
  const rt = {
    ctx,
    config: {},
    home,
    warn: () => {},
    catalog: async () => [{ ref: 'deepseek-account/deepseek-flash', name: 'DeepSeek-V4.1-Flash', input: ['text', 'image'] }],
    defaultRef: () => 'deepseek-account/deepseek-flash',
    isLocalAgentRef: () => false,
    ownRequest: () => false,
    tagUsage: messages => messages,
  }
  imagesInstall(rt)
  const [line] = await rt.imagesForGroup([{ attachmentId: 'sha256:abcdef1234567890', name: 'shot.png' }], 'g1')
  assert.equal(calls, 2)
  assert.match(line, /Image: Retry banner\./)
})

test('image OCR preserves failure.code and failure.status when vision LLM stream returns error', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-images-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const warnings = []
  const ctx = {
    on: () => () => {},
    llm: {
      providerRetryPolicy: () => ({ mode: 'disabled', maxRetries: 0 }),
      resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }),
      async *stream() {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', status: 429, message: 'vision rate limited' } } }
      },
    },
  }
  const rt = {
    ctx,
    config: {},
    home,
    warn: (...args) => warnings.push(args),
    catalog: async () => [{ ref: 'deepseek-account/deepseek-flash', name: 'DeepSeek-V4.1-Flash', input: ['text', 'image'] }],
    defaultRef: () => 'deepseek-account/deepseek-flash',
    isLocalAgentRef: () => false,
    ownRequest: () => false,
    tagUsage: messages => messages,
  }
  imagesInstall(rt)
  await rt.imagesForGroup([{ attachmentId: 'sha256:errcode1234567890', name: 'shot.png' }], 'g1')
  const warnCall = warnings.find(args => typeof args[0] === 'string' && args[0].includes('could not read image'))
  assert.ok(warnCall, 'expected image OCR failure warning')
  const err = warnCall.find(arg => arg instanceof Error)
  assert.ok(err, 'expected Error instance passed to rt.warn')
  assert.equal(err.code, 'RATE_LIMIT')
  assert.equal(err.status, 429)
})

test('the image note names read_document only when DeepSeek OCR is on', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-images-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const attachment = { attachmentId: 'sha256:img-1', name: 'note.png' }
  const makeRt = (prefs) => {
    const rt = {
      ctx: { on: () => () => {}, effect: f => f(), llm: { resolveModelInfo: async () => ({}) } },
      config: {}, home, warn: () => {},
      state: { prefs },
      teamTools: [],
      catalog: async () => [], defaultRef: () => undefined,
      isLocalAgentRef: () => false, ownRequest: () => false,
      tagUsage: m => m,
    }
    servicesInstall(rt)
    imagesInstall(rt)
    return rt
  }
  // With OCR on, the group note names the tool and the full attachment id.
  const on = makeRt({ deepseekServices: { ocr: true } })
  const [line] = await on.imagesForGroup([attachment], 'g1')
  assert.match(line, /read_document/)
  assert.match(line, /sha256:img-1/)
  // With OCR off, the note stays as before.
  const off = makeRt({})
  const [plain] = await off.imagesForGroup([attachment], 'g1')
  assert.doesNotMatch(plain, /read_document/)
})

test('imagesForGroup stays neutral when no OCR model is available, while text-only members still receive the fallback warning', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-images-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const hooks = new Map()
  const sent = []
  const ctx = {
    on: (name, fn) => { hooks.set(name, fn); return () => hooks.delete(name) },
    get: name => (name === 'attachments' ? { imageHostPath: () => '/tmp/shot.png' } : undefined),
    llm: {
      resolveModelInfo: async (_provider, model) => ({
        inputModalities: model === 'text-only' ? ['text'] : ['text', 'image'],
      }),
      async *stream(options) {
        sent.push(options)
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }
  const rt = {
    ctx,
    config: {},
    home,
    load: async () => {},
    warn: () => {},
    roomOf: () => undefined,
    catalog: async () => [
      { ref: 'deepseek/text-only', name: 'TextOnly', input: ['text'] },
      { ref: 'local-claude-code/sonnet', name: 'Claude', input: ['text', 'image'] },
    ],
    defaultRef: () => 'deepseek/text-only',
    isLocalAgentRef: ref => typeof ref === 'string' && ref.startsWith('local-'),
    ownRequest: () => false,
    tagUsage: messages => messages,
  }
  imagesInstall(rt)

  const attachment = { attachmentId: 'sha256:1234567890abcdef', name: 'shot.png' }
  const [groupLine] = await rt.imagesForGroup([attachment], 'r1')
  assert.equal(groupLine, '[Image "shot.png" (read-only copy saved at "/tmp/shot.png") attached]')
  assert.doesNotMatch(groupLine, /could not be read|Ask the user/i)

  const streamHook = hooks.get('llm/stream')
  const msg = { role: 'user', content: [{ type: 'text', text: groupLine }, { type: 'image', attachment }] }
  // Vision member passes straight through with the raw image block intact.
  let passedVision = false
  const visionChunks = []
  for await (const chunk of streamHook({ sessionId: 'm1', provider: 'local-claude-code', model: 'sonnet', messages: [msg] }, async function* () {
    passedVision = true
    yield { type: 'finish', reason: { kind: 'stop' } }
  })) visionChunks.push(chunk)
  assert.equal(passedVision, true)
  assert.equal(visionChunks.length, 1)

  // Text-only member rewrites the raw image block into an explicit "you cannot see images" fallback.
  const textChunks = []
  for await (const chunk of streamHook({ sessionId: 'm2', provider: 'deepseek', model: 'text-only', messages: [msg] }, async function* () {})) textChunks.push(chunk)
  assert.equal(textChunks.length, 1)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].messages[0].content[1].type, 'text')
  assert.match(sent[0].messages[0].content[1].text, /you cannot see images and it could not be read right now/i)
})

test('assembleLlmStream forwards lifetime disposal signal to in-flight streams and stops on disabled retry policies', async () => {
  const lifetime = new AbortController()
  let seenSignal
  const streaming = assembleLlmStream({
    llm: {
      async *stream(options) {
        seenSignal = options.signal
        await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true }))
        yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'disposed' } } }
      },
    },
  }, { provider: 'deepseek', model: 'v4', messages: [], signal: AbortSignal.timeout(60_000) }, { signal: lifetime.signal })
  lifetime.abort()
  const aborted = await streaming
  assert.equal(seenSignal.aborted, true)
  assert.equal(aborted.finish.kind, 'aborted')

  let disabledCalls = 0
  const disabled = await assembleLlmStream({
    llm: {
      providerRetryPolicy: () => ({ mode: 'disabled', initialDelayMs: 1, maxDelayMs: 5, jitterRatio: 0 }),
      async *stream() {
        disabledCalls += 1
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TRANSPORT', message: 'DeepSeek Messages transport failed' } } }
      },
    },
  }, { provider: 'deepseek', model: 'v4', messages: [] })
  assert.equal(disabledCalls, 1)
  assert.equal(disabled.finish.kind, 'error')
})


// A request carrying an uploaded file must tell the model the attachment_id
// read_document accepts: the file block's handle text names only the saved
// private path. The llm/stream seam keeps the file block and adds a hint note.
function streamBench(t, { prefs = {}, vision = true, bot = true, attachmentsService, fsService, sessionsService, deferredOwnership = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-files-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const listeners = new Map()
  const streamCalls = []
  const ctx = {
    on: (name, listener) => { listeners.set(name, listener); return () => {} },
    effect: f => f(),
    get: name => (name === 'attachments' ? attachmentsService : name === 'fs' ? fsService : name === 'sessions' ? sessionsService : undefined),
    llm: {
      listConfigurableProviders: () => [],
      providerRetryPolicy: () => ({ mode: 'normal', maxRetries: 1, retryableCodes: [], initialDelayMs: 1, maxDelayMs: 5, jitterRatio: 0 }),
      // The request model 'v4' reads images unless the bench asks for text-only;
      // the OCR route 'v4v' always does so the image-reading path stays usable.
      resolveModelInfo: async (provider, model) => ({ inputModalities: ['text', ...(vision || model === 'v4v' ? ['image'] : [])] }),
      async *stream(options) {
        streamCalls.push(options)
        yield { type: 'text-delta', index: 0, text: 'Image: page corner.' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }
  // deferredOwnership simulates a cold start: chat/group ownership exists only
  // inside rt.load(), so isBotSession answers false until the load resolves.
  let ownershipLoaded = !deferredOwnership
  const rt = {
    ctx, config: {}, home,
    state: { prefs },
    teamTools: [],
    warn: () => {},
    load: async () => { ownershipLoaded = true },
    roomOf: () => undefined,
    ownRequest: () => false,
    isBotSession: () => bot && ownershipLoaded,
    readOnly: () => undefined,
    catalog: async () => [{ ref: 'deepseek/v4v', name: 'Vision', input: ['text', 'image'] }],
    defaultRef: () => 'deepseek/v4v',
    isLocalAgentRef: () => false,
    tagUsage: m => m,
  }
  servicesInstall(rt)
  imagesInstall(rt)
  const drain = async (options) => {
    let nextUsed = false
    const next = async function* () { nextUsed = true; yield { type: 'finish', reason: { kind: 'stop' } } }
    for await (const chunk of listeners.get('llm/stream')(options, next)) void chunk
    return nextUsed
  }
  const options = messages => ({ provider: 'deepseek', model: 'v4', sessionId: 's1', messages })
  return { streamCalls, drain, options }
}

test('a file block gains a read_document attachment_id hint only when OCR is on', async (t) => {
  const file = id => ({ type: 'file', attachment: { attachmentId: id, name: `${id}.pdf`, bytes: 10 } })
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'read this' }, file('sha256:file-1')] }]

  const off = streamBench(t)
  assert.equal(await off.drain(off.options(messages)), true, 'OCR off passes the request downstream untouched')
  assert.equal(off.streamCalls.length, 0)

  const on = streamBench(t, { prefs: { deepseekServices: { ocr: true } } })
  assert.equal(await on.drain(on.options(messages)), false)
  assert.equal(on.streamCalls.length, 1)
  const content = on.streamCalls[0].messages[0].content
  assert.equal(content.length, 3, 'text + file + hint')
  assert.equal(content[1], messages[0].content[1], 'the original file block is kept')
  const hint = content[2]
  assert.deepEqual(Object.keys(hint), ['type', 'text'], 'the hint uses only public text-block fields')
  assert.match(hint.text, /read_document/)
  assert.match(hint.text, /attachment_id "sha256:file-1"/)
  assert.match(hint.text, /do not pass its storage path/)
  // The caller's blocks were not mutated.
  assert.equal(messages[0].content.length, 2)
})

test('file hints name each upload by its own id and stay idempotent on re-entry', async (t) => {
  const on = streamBench(t, { prefs: { deepseekServices: { ocr: true } } })
  const blocks = [
    { type: 'file', attachment: { attachmentId: 'sha256:one', name: 'a.pdf', bytes: 1 } },
    { type: 'file', attachment: { attachmentId: 'sha256:two', name: 'b.pdf', bytes: 2 } },
  ]
  assert.equal(await on.drain(on.options([{ role: 'user', content: blocks }])), false)
  const content = on.streamCalls[0].messages[0].content
  assert.equal(content.filter(block => block.type === 'file').length, 2)
  const hints = content.filter(block => block.type === 'text')
  assert.match(hints[0].text, /attachment_id "sha256:one"/)
  assert.match(hints[1].text, /attachment_id "sha256:two"/)
  // A request whose files are already hinted (this listener's own rewrite on
  // re-entry) passes downstream unchanged instead of re-dispatching forever.
  assert.equal(await on.drain(on.options(on.streamCalls[0].messages)), true)
  assert.equal(on.streamCalls.length, 1)
})

test('file + image coexist: the image becomes its reading, the file keeps its hint', async (t) => {
  const on = streamBench(t, { prefs: { deepseekServices: { ocr: true } }, vision: false })
  const content = [
    { type: 'image', attachment: { attachmentId: 'sha256:img-9', name: 'page.png' } },
    { type: 'file', attachment: { attachmentId: 'sha256:doc-9', name: 'doc.pdf', bytes: 5 } },
  ]
  await on.drain(on.options([{ role: 'user', content }]))
  // Call 1 is the vision model's own OCR read; call 2 is the rewritten request.
  const sent = on.streamCalls.at(-1).messages[0].content
  assert.equal(sent[0].type, 'text')
  assert.match(sent[0].text, /\[Image "page\.png"/)
  assert.match(sent[0].text, /page corner/)
  assert.equal(sent[1].type, 'file', 'the file block still rides the request')
  assert.equal(sent[2].type, 'text')
  assert.match(sent[2].text, /attachment_id "sha256:doc-9"/)
})

test('a plain DSH session gets no read_document hints — it lacks the tool', async (t) => {
  const file = { type: 'file', attachment: { attachmentId: 'sha256:out', name: 'out.pdf', bytes: 3 } }
  const prefs = { deepseekServices: { ocr: true } }
  // OCR on, but the session is not the team's: files pass downstream unhinted.
  const plain = streamBench(t, { prefs, bot: false })
  assert.equal(await plain.drain(plain.options([{ role: 'user', content: [file] }])), true)
  assert.equal(plain.streamCalls.length, 0)
  // The same gate stops the image note's read_document mention while the
  // image→text conversion itself is unchanged.
  const withImage = streamBench(t, { prefs, vision: false, bot: false })
  await withImage.drain(withImage.options([{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'sha256:im-1', name: 'p.png' } }] }]))
  const sent = withImage.streamCalls.at(-1).messages[0].content
  assert.equal(sent[0].type, 'text')
  assert.match(sent[0].text, /page corner/)
  assert.doesNotMatch(sent[0].text, /read_document/)
})

test('a file block without a usable attachment id passes through unhinted', async (t) => {
  const on = streamBench(t, { prefs: { deepseekServices: { ocr: true } } })
  const content = [{ type: 'file', attachment: { name: 'nameless.pdf' } }]
  assert.equal(await on.drain(on.options([{ role: 'user', content }])), true)
  assert.equal(on.streamCalls.length, 0)
})

function idleOffloadBench(t, { withMaintenance = true, initialStatus = 'idle', config = { imageOffloadMaxLive: 0 }, tokens, lines } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-img-offload-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const listeners = new Map()
  const warnings = []
  const appended = []
  let flushed = 0
  let switching = false
  let checking = false
  let compacting = false
  const events = [
    { seq: 0, type: 'user/message', data: { content: [{ type: 'image', attachment: { attachmentId: 'sha256:img-live' } }] } },
  ]
  const session = {
    id: 's1',
    get seq() { return events.length },
    surface: {
      get nodes() { return events.map((_, idx) => idx) },
    },
    eventAt: seq => events[seq],
    deriveEventMessage: (event) => {
      if (event?.type !== 'user/message') return undefined
      const offloadedIndexes = new Set()
      for (const entry of appended) {
        if (entry.type !== 'image/offload') continue
        for (const target of entry.data.targets) {
          if (target.seq !== event.seq) continue
          for (const index of target.imageIndexes) offloadedIndexes.add(index)
        }
      }
      let imageIndex = 0
      return {
        content: event.data.content.map((block) => {
          if (block.type !== 'image') return block
          const offloaded = offloadedIndexes.has(imageIndex)
          imageIndex += 1
          return offloaded ? { ...block, offloaded: true } : block
        }),
      }
    },
    append: (type, data) => {
      const seq = events.length
      const record = { seq, type, data }
      events.push(record)
      appended.push(record)
    },
  }
  let maintenanceCalls = 0
  let maintenanceBehavior = null
  const agent = {
    id: 's1',
    session,
    ...(initialStatus === undefined ? {} : { status: initialStatus }),
    ...(withMaintenance
      ? {
          runMaintenance: async (job) => {
            maintenanceCalls += 1
            if (maintenanceBehavior) return maintenanceBehavior(job)
            const prevStatus = agent.status
            agent.status = 'maintenance'
            try {
              return await job(new AbortController().signal)
            } finally {
              agent.status = prevStatus
            }
          },
        }
      : {}),
  }
  const ctx = {
    on: (name, fn) => {
      const list = listeners.get(name) ?? []
      list.push(fn)
      listeners.set(name, list)
      return () => {}
    },
    effect: f => f(),
    sessions: {
      messageProjections: [{ type: 'image/offload' }],
      flush: async () => {
        if (bench.flushError) throw bench.flushError
        flushed += 1
      },
    },
  }
  const rt = {
    ctx,
    config,
    home,
    warn: (...args) => warnings.push(args),
    readOnly: () => undefined,
    isBotSession: id => id === 's1',
    isSwitchingPart: () => switching,
    isCheckingContext: () => checking,
    isCompactingPart: () => compacting,
    ...(tokens === undefined ? {} : { sessionTokens: () => tokens }),
    ...(lines === undefined ? {} : { contextRuntime: { linesForSession: async () => lines } }),
  }
  imagesInstall(rt)
  const emitIdle = async () => {
    for (const fn of listeners.get('agent/status') ?? []) fn({ agent, status: 'idle' })
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
  }
  const addImage = (id = `sha256:img-${events.length}`) => {
    const event = { seq: events.length, type: 'user/message', data: { content: [{ type: 'image', attachment: { attachmentId: id } }] } }
    events.push(event)
    for (const fn of listeners.get('session/event') ?? []) fn(session, event)
    return event.seq
  }
  const bench = {
    rt,
    events,
    session,
    agent,
    appended,
    warnings,
    addImage,
    flushError: null,
    get flushed() { return flushed },
    get maintenanceCalls() { return maintenanceCalls },
    setSwitching: v => { switching = v },
    setChecking: v => { checking = v },
    setCompacting: v => { compacting = v },
    setMaintenanceBehavior: fn => { maintenanceBehavior = fn },
    emitIdle,
  }
  return bench
}

test('idle image offload skips failed or aborted turns and offloads after a subsequent stop turn', async (t) => {
  const bench = idleOffloadBench(t)

  // Failed turn (e.g. 429/503): image must stay live for Retry.
  bench.events.push({ seq: 1, type: 'turn/end', data: { reason: { kind: 'error', failure: { code: 'RATE_LIMIT' } } } })
  await bench.emitIdle()
  assert.equal(bench.appended.length, 0)
  assert.equal(bench.maintenanceCalls, 0)

  // Aborted turn: image must also stay live.
  bench.events.push({ seq: 2, type: 'turn/end', data: { reason: { kind: 'aborted' } } })
  await bench.emitIdle()
  assert.equal(bench.appended.length, 0)
  assert.equal(bench.maintenanceCalls, 0)

  // Subsequent successful turn completes -> retained sessionsWithImages allows offload inside runMaintenance.
  bench.events.push({ seq: 3, type: 'turn/end', data: { reason: { kind: 'stop' } } })
  await bench.emitIdle()
  assert.equal(bench.maintenanceCalls, 1)
  assert.equal(bench.appended.length, 1)
  assert.deepEqual(bench.appended[0].data.targets, [{ seq: 0, imageIndexes: [0] }])
  assert.equal(bench.flushed, 1)
  assert.equal(bench.warnings.length, 0)
})

test('idle image offload skips while switching, compacting, or non-idle, and serializes inside runMaintenance with inner re-check', async (t) => {
  const bench = idleOffloadBench(t)
  bench.events.push({ seq: 1, type: 'turn/end', data: { reason: { kind: 'stop' } } })

  bench.setSwitching(true)
  await bench.emitIdle()
  assert.equal(bench.appended.length, 0)
  bench.setSwitching(false)

  bench.setCompacting(true)
  await bench.emitIdle()
  assert.equal(bench.appended.length, 0)
  bench.setCompacting(false)

  bench.agent.status = 'running'
  await bench.emitIdle()
  assert.equal(bench.appended.length, 0)
  bench.agent.status = 'idle'

  // Even if compaction begins right as runMaintenance acquires the lock, inner re-check defers cleanly.
  bench.setMaintenanceBehavior(async (job) => {
    bench.setCompacting(true)
    try {
      return await job(new AbortController().signal)
    } finally {
      bench.setCompacting(false)
    }
  })
  await bench.emitIdle()
  assert.equal(bench.maintenanceCalls, 1)
  assert.equal(bench.appended.length, 0)

  // Next idle with clear guards succeeds.
  bench.setMaintenanceBehavior(null)
  await bench.emitIdle()
  assert.equal(bench.maintenanceCalls, 2)
  assert.equal(bench.appended.length, 1)
  assert.equal(bench.flushed, 1)
  assert.equal(bench.warnings.length, 0)
})

test('idle image offload silently re-arms on busy/cancelled runMaintenance and stays compatible with mocks lacking runMaintenance', async (t) => {
  const bench = idleOffloadBench(t)
  bench.events.push({ seq: 1, type: 'turn/end', data: { reason: { kind: 'stop' } } })

  // Busy before entering callback (matches real DSH runMaintenance synchronous throw).
  bench.setMaintenanceBehavior(() => {
    throw new Error('agent "s1" already has active work')
  })
  await bench.emitIdle()
  assert.equal(bench.appended.length, 0)
  assert.equal(bench.warnings.length, 0, 'busy runMaintenance must not spam warnings')

  // Aborted maintenance signal inside callback also stays silent and re-arms.
  bench.setMaintenanceBehavior(async (job) => {
    const ctrl = new AbortController()
    ctrl.abort()
    return job(ctrl.signal)
  })
  await bench.emitIdle()
  assert.equal(bench.appended.length, 0)
  assert.equal(bench.warnings.length, 0, 'aborted runMaintenance must not spam warnings')

  // Unexpected flush failure DOES warn and re-arms for a later retry.
  bench.setMaintenanceBehavior(null)
  bench.flushError = new Error('disk full')
  await bench.emitIdle()
  assert.equal(bench.warnings.length, 1)
  bench.flushError = null

  // Lightweight mock without runMaintenance or agent.status still works.
  const light = idleOffloadBench(t, { withMaintenance: false, initialStatus: undefined })
  await light.emitIdle()
  assert.equal(light.appended.length, 1)
  assert.equal(light.flushed, 1)
  assert.equal(light.warnings.length, 0)
})

test('idle image offload skips runMaintenance when no live images exist and defers while context check is active', async (t) => {
  // Text-only session must never acquire runMaintenance on idle.
  const textOnly = idleOffloadBench(t)
  textOnly.events.length = 0
  textOnly.events.push({ seq: 0, type: 'user/message', data: { content: [{ type: 'text', text: 'hello' }] } })
  textOnly.events.push({ seq: 1, type: 'turn/end', data: { reason: { kind: 'stop' } } })
  await textOnly.emitIdle()
  assert.equal(textOnly.maintenanceCalls, 0, 'text-only session must not contend for runMaintenance')
  assert.equal(textOnly.appended.length, 0)

  // Live image present, but checkContext is currently active (isCheckingContext=true): defer without acquiring lock.
  const busy = idleOffloadBench(t)
  busy.events.push({ seq: 1, type: 'turn/end', data: { reason: { kind: 'stop' } } })
  busy.setChecking(true)
  await busy.emitIdle()
  assert.equal(busy.maintenanceCalls, 0, 'must not acquire runMaintenance while checkContext is running')
  assert.equal(busy.appended.length, 0)

  // Once checkContext finishes, next idle offloads cleanly.
  busy.setChecking(false)
  await busy.emitIdle()
  assert.equal(busy.maintenanceCalls, 1)
  assert.equal(busy.appended.length, 1)
})

test('idle image offload keeps up to four live images without taking runMaintenance', async (t) => {
  const bench = idleOffloadBench(t, { config: {} })
  bench.events.push({ seq: 1, type: 'turn/end', data: { reason: { kind: 'stop' } } })

  await bench.emitIdle()
  assert.equal(bench.maintenanceCalls, 0, 'one live image must stay hot below the count and pressure lines')
  assert.equal(bench.appended.length, 0)

  bench.addImage()
  bench.addImage()
  bench.addImage()
  bench.events.push({ seq: bench.events.length, type: 'turn/end', data: { reason: { kind: 'stop' } } })
  await bench.emitIdle()
  assert.equal(bench.maintenanceCalls, 0, 'four live images must still stay hot')
  assert.equal(bench.appended.length, 0)

  bench.addImage()
  bench.events.push({ seq: bench.events.length, type: 'turn/end', data: { reason: { kind: 'stop' } } })
  await bench.emitIdle()
  assert.equal(bench.maintenanceCalls, 1, 'the fifth live image offloads only the oldest one')
  assert.deepEqual(bench.appended[0].data.targets, [{ seq: 0, imageIndexes: [0] }])

  await bench.emitIdle()
  assert.equal(bench.maintenanceCalls, 1, 'the four images left live must not be offloaded on the next idle')
  assert.equal(bench.appended.length, 1)
})

test('idle image offload with six live images unloads only the oldest two', async (t) => {
  const bench = idleOffloadBench(t, { config: {} })
  for (let index = 0; index < 5; index += 1) bench.addImage()
  bench.events.push({ seq: bench.events.length, type: 'turn/end', data: { reason: { kind: 'stop' } } })

  await bench.emitIdle()
  assert.equal(bench.maintenanceCalls, 1)
  assert.deepEqual(bench.appended[0].data.targets, [
    { seq: 0, imageIndexes: [0] },
    { seq: 1, imageIndexes: [0] },
  ])
})

test('idle image offload unloads even one old image at the context pressure line', async (t) => {
  const low = idleOffloadBench(t, { config: {}, tokens: 499, lines: { check: 1000 } })
  low.events.push({ seq: 1, type: 'turn/end', data: { reason: { kind: 'stop' } } })
  await low.emitIdle()
  assert.equal(low.maintenanceCalls, 0)
  assert.equal(low.appended.length, 0)

  const high = idleOffloadBench(t, { config: {}, tokens: 500, lines: { check: 1000 } })
  high.events.push({ seq: 1, type: 'turn/end', data: { reason: { kind: 'stop' } } })
  await high.emitIdle()
  assert.equal(high.maintenanceCalls, 1)
  assert.deepEqual(high.appended[0].data.targets, [{ seq: 0, imageIndexes: [0] }])
})

test('pressure check prefers workingTokens over cumulative log tokens and re-checks guards after async lookup', async (t) => {
  // 1. Self-compacted CLI has high cumulative sessionTokens (900) but low workingTokens (100): must stay live.
  const cli = idleOffloadBench(t, { config: {}, tokens: 900, lines: { check: 1000 } })
  cli.rt.contextRuntime.measure = () => ({ workingTokens: 100, logTokens: 900 })
  cli.events.push({ seq: 1, type: 'turn/end', data: { reason: { kind: 'stop' } } })
  await cli.emitIdle()
  assert.equal(cli.maintenanceCalls, 0, 'low workingTokens must not trigger pressure offload even if cumulative log tokens are high')
  assert.equal(cli.appended.length, 0)

  // 2. If checkContext becomes active while async linesForSession is pending, do not contend for runMaintenance.
  const raced = idleOffloadBench(t, { config: {}, tokens: 800, lines: { check: 1000 } })
  let releaseLines
  raced.rt.contextRuntime.linesForSession = () => new Promise((resolve) => {
    releaseLines = () => resolve({ check: 1000 })
  })
  raced.events.push({ seq: 1, type: 'turn/end', data: { reason: { kind: 'stop' } } })
  const pendingIdle = raced.emitIdle()
  await new Promise(resolve => setImmediate(resolve))
  raced.setChecking(true)
  releaseLines?.()
  await pendingIdle
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(raced.maintenanceCalls, 0, 'must re-check guards after async linesForSession before taking runMaintenance')
  assert.equal(raced.appended.length, 0)
})


// ---------------------------------------------------------------------------
// #2976: offloaded image placeholder wording. An image the model saw and
// answered must never read as "omitted"; the replacement names what happened,
// keeps every fact of the durable block, and is stable across turns so the
// prompt cache prefix never mutates.

test('formatOffloadedImageBlock for a delivered image says it was really seen and keeps identity, path, and copy warning', () => {
  const attachment = { attachmentId: 'sha256:abcdef1234567890', mediaType: 'image/png', bytes: 2048, width: 1988, height: 1298, name: 'panel.png' }
  const block = { type: 'image', offloaded: true, attachment }
  const out = formatOffloadedImageBlock(block, { deliveredEarlier: true, readonlyPath: '/data/images/panel.png' })
  assert.deepEqual(Object.keys(out).sort(), ['text', 'type'])
  assert.equal(out.type, 'text')
  assert.match(out.text, /^\[Image "panel\.png" \(sha256:abcdef1234567890\) was delivered to you as an image on its original turn/)
  assert.match(out.text, /observed or answered from it was really seen and stays valid/)
  assert.match(out.text, /removed from the replayed history to save context/)
  assert.match(out.text, /not visible in this request/)
  assert.match(out.text, /normalized copy \(read-only[^)]*\) is saved at "\/data\/images\/panel\.png" \(1988x1298px, image\/png\)\./)
  assert.match(out.text, /Copy it to a writable path ending in \.png before editing\./)
  assert.match(out.text, /read that copy with read_image\./)
  assert.doesNotMatch(out.text, /omitted/i)
  // The input block is not mutated.
  assert.deepEqual(block, { type: 'image', offloaded: true, attachment })
})

test('formatOffloadedImageBlock for an unanswered-turn image says it is not in this request, without claiming it was never seen', () => {
  const attachment = { attachmentId: 'sha256:0000111122223333', mediaType: 'image/jpeg', bytes: 100, width: 8, height: 8, name: 'new.jpg' }
  const out = formatOffloadedImageBlock({ type: 'image', offloaded: true, attachment }, { deliveredEarlier: false, readonlyPath: '/x/y.jpg' })
  assert.match(out.text, /is not included in this request: it was removed to fit request image limits/)
  assert.doesNotMatch(out.text, /never|delivered to you|stays valid/i)
  assert.match(out.text, /"new\.jpg" \(sha256:0000111122223333\)/)
  assert.match(out.text, /\/x\/y\.jpg/)
  assert.match(out.text, /ending in \.jpg before editing/)
  assert.doesNotMatch(out.text, /omitted/i)
})

test('formatOffloadedImageBlock without a readable copy asks for a re-attach and leaks no path', () => {
  const attachment = { attachmentId: 'sha256:zzzz9999', mediaType: 'image/webp', bytes: 5, width: 2, height: 2, name: 'gone.webp' }
  for (const deliveredEarlier of [true, false]) {
    const out = formatOffloadedImageBlock({ type: 'image', offloaded: true, attachment }, { deliveredEarlier })
    assert.match(out.text, /No readable copy of it is available here/)
    assert.match(out.text, /ask the user to attach the image again if it is needed/)
    assert.doesNotMatch(out.text, /read_image/)
    assert.doesNotMatch(out.text, /undefined|null/)
  }
})

test('formatOffloadedImageBlock is deterministic and degrades gracefully on sparse refs', () => {
  const sparse = { attachmentId: 'sha256:sparse1' }
  const block = { type: 'image', offloaded: true, attachment: sparse }
  const one = formatOffloadedImageBlock(block, { deliveredEarlier: true, readonlyPath: '/p/img' })
  const two = formatOffloadedImageBlock(block, { deliveredEarlier: true, readonlyPath: '/p/img' })
  assert.equal(one.text, two.text, 'same inputs must produce byte-identical text')
  // No name falls back to the bare attachment id; no dimensions or media type
  // drops the detail clause and the extension-specific copy note instead of
  // printing "undefined".
  assert.match(one.text, /\[Image sha256:sparse1 was delivered/)
  assert.doesNotMatch(one.text, /undefined|NaN/)
  assert.doesNotMatch(one.text, /px, image\//)
  assert.match(one.text, /Copy it to a writable path before editing\./)
  // Determinism holds across the dimensions both ways.
  const other = formatOffloadedImageBlock(block, { deliveredEarlier: false, readonlyPath: '/p/img' })
  assert.notEqual(one.text, other.text)
  assert.equal(other.text, formatOffloadedImageBlock(block, { deliveredEarlier: false, readonlyPath: '/p/img' }).text)
})

test('formatOffloadedImageBlock quotes names and paths verbatim and honors a custom inspection hint', () => {
  const attachment = { attachmentId: 'sha256:q1', mediaType: 'image/gif', bytes: 1, width: 1, height: 1, name: 'a "quoted" name.png' }
  const out = formatOffloadedImageBlock({ type: 'image', offloaded: true, attachment }, {
    deliveredEarlier: true,
    readonlyPath: '/tmp/dir with spaces/pic.gif',
    inspectTool: 'your file or image reading tools',
  })
  assert.match(out.text, /"a \\"quoted\\" name\.png"/)
  assert.match(out.text, /"\/tmp\/dir with spaces\/pic\.gif"/)
  assert.match(out.text, /read that copy with your file or image reading tools\./)
  assert.match(out.text, /ending in \.gif before editing/)
})

test('assistantAnsweredMessages marks exactly the messages a reply follows', () => {
  const u1 = { role: 'user', content: [] }
  const a1 = { role: 'assistant', content: [] }
  const t1 = { role: 'tool', content: [] }
  const u2 = { role: 'user', content: [] }
  const lookup = assistantAnsweredMessages([u1, a1, t1, u2])
  assert.equal(lookup.get(u1), true, 'a user message before the reply was answered')
  assert.equal(lookup.get(a1), false, 'the assistant message itself is not followed by a newer reply')
  assert.equal(lookup.get(t1), false)
  assert.equal(lookup.get(u2), false)
  // Recomputing over the same history is stable.
  assert.equal(assistantAnsweredMessages([u1, a1, t1, u2]).get(u1), true)
})

test('llm/stream projects offloaded images of Bot sessions into the delivered-earlier wording without mutating the request', async (t) => {
  const bench = streamBench(t, {
    attachmentsService: { imageHostPath: () => '/tmp/normalized/seen.png' },
  })
  const imageBlock = {
    type: 'image',
    offloaded: true,
    attachment: { attachmentId: 'sha256:seen-before', mediaType: 'image/png', bytes: 9, width: 3, height: 4, name: 'seen.png' },
  }
  const oldUser = { role: 'user', content: [{ type: 'text', text: 'look' }, imageBlock] }
  const reply = { role: 'assistant', content: [{ type: 'text', text: 'the panel shows three tabs' }] }
  const followUp = { role: 'user', content: [{ type: 'text', text: 'what was the leftmost tab?' }] }
  const messages = [oldUser, reply, followUp]
  const nextUsed = await bench.drain(bench.options(messages))
  assert.equal(nextUsed, false, 'the offloaded request is redispatched with rewritten content')
  assert.equal(bench.streamCalls.length, 1)
  const sent = bench.streamCalls[0].messages
  assert.equal(sent.length, 3, 'message count and order are preserved')
  assert.equal(sent[0].content[0].type, 'text')
  assert.equal(sent[0].content[1].type, 'text', 'the offloaded image became text')
  assert.match(sent[0].content[1].text, /delivered to you as an image on its original turn/)
  assert.match(sent[0].content[1].text, /really seen and stays valid/)
  assert.match(sent[0].content[1].text, /"\/tmp\/normalized\/seen\.png" \(3x4px, image\/png\)/, 'the normalized copy path and dimensions survive')
  assert.match(sent[0].content[1].text, /read that copy with read_image\./)
  assert.doesNotMatch(sent[0].content[1].text, /omitted/i)
  assert.equal(sent[1], reply, 'an untouched message keeps its identity')
  assert.equal(sent[2], followUp, 'a message without images keeps its identity')
  // The caller's original blocks are not mutated in place.
  assert.equal(imageBlock.type, 'image')
  assert.equal(imageBlock.offloaded, true)
  assert.equal(oldUser.content.length, 2)
  assert.equal(oldUser.content[1], imageBlock)
})

test('llm/stream says an offloaded image of the unanswered turn is not in this request', async (t) => {
  const bench = streamBench(t)
  const current = {
    role: 'user',
    content: [
      { type: 'text', text: 'inspect these' },
      { type: 'image', offloaded: true, attachment: { attachmentId: 'sha256:fresh-off', mediaType: 'image/png', bytes: 1, width: 1, height: 1, name: 'now.png' } },
    ],
  }
  await bench.drain(bench.options([current]))
  const sent = bench.streamCalls[0].messages[0].content[1]
  assert.match(sent.text, /is not included in this request: it was removed to fit request image limits/)
  assert.doesNotMatch(sent.text, /delivered to you as an image/)
  assert.doesNotMatch(sent.text, /omitted/i)
})

test('llm/stream offloaded projection is position-stable across repeated turns of the same history', async (t) => {
  const bench = streamBench(t)
  const imageBlock = { type: 'image', offloaded: true, attachment: { attachmentId: 'sha256:stable1', mediaType: 'image/png', bytes: 2, width: 2, height: 2, name: 's.png' } }
  const history = extra => [
    { role: 'user', content: [imageBlock] },
    { role: 'assistant', content: [{ type: 'text', text: 'saw it' }] },
    ...extra,
  ]
  // Turn T+1: follow-up after the reply.
  await bench.drain(bench.options(history([{ role: 'user', content: [{ type: 'text', text: 'q1' }] }])))
  const firstText = bench.streamCalls.at(-1).messages[0].content[0].text
  // Turn T+2: one more exchange later, the wording for the same position is identical.
  await bench.drain(bench.options(history([
    { role: 'user', content: [{ type: 'text', text: 'q1' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'a1' }] },
    { role: 'user', content: [{ type: 'text', text: 'q2' }] },
  ])))
  const secondText = bench.streamCalls.at(-1).messages[0].content[0].text
  assert.equal(firstText, secondText, 'the placeholder of an answered position never mutates across turns')
})

test('llm/stream leaves offloaded images of local-agent Bot sessions to the adapter projection', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-files-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const listeners = new Map()
  const ctx = {
    on: (name, listener) => { listeners.set(name, listener); return () => {} },
    effect: f => f(),
    get: () => undefined,
    llm: { resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }) },
  }
  const rt = {
    ctx, config: {}, home,
    warn: () => {},
    load: async () => {},
    roomOf: () => undefined,
    ownRequest: () => false,
    isBotSession: () => true,
    // A local route must not get the read_image wording here: its CLI reads
    // files with its own tools, so the adapter projects these blocks itself.
    isLocalAgentRef: ref => ref.startsWith('local-codex-cli/'),
    catalog: async () => [],
    defaultRef: () => undefined,
    tagUsage: m => m,
  }
  imagesInstall(rt)
  const imageBlock = { type: 'image', offloaded: true, attachment: { attachmentId: 'sha256:local1', mediaType: 'image/png', bytes: 1, width: 1, height: 1 } }
  const messages = [
    { role: 'user', content: [imageBlock] },
    { role: 'assistant', content: [{ type: 'text', text: 'saw it' }] },
    { role: 'user', content: [{ type: 'text', text: 'next' }] },
  ]
  let nextUsed = false
  const next = async function* () { nextUsed = true; yield { type: 'finish', reason: { kind: 'stop' } } }
  for await (const chunk of listeners.get('llm/stream')({ provider: 'local-codex-cli', model: 'gpt', sessionId: 's1', messages }, next)) void chunk
  assert.equal(nextUsed, true, 'the request passes downstream untouched for the adapter to project')
})

test('llm/stream leaves offloaded images of non-Bot sessions to the route projection', async (t) => {
  const bench = streamBench(t, { bot: false })
  const imageBlock = { type: 'image', offloaded: true, attachment: { attachmentId: 'sha256:classic1', mediaType: 'image/png', bytes: 2, width: 1, height: 1 } }
  const messages = [
    { role: 'user', content: [imageBlock] },
    { role: 'assistant', content: [{ type: 'text', text: 'saw it' }] },
    { role: 'user', content: [{ type: 'text', text: 'next' }] },
  ]
  assert.equal(await bench.drain(bench.options(messages)), true, 'a classic session passes downstream untouched')
  assert.equal(bench.streamCalls.length, 0)
  assert.equal(messages[0].content[0], imageBlock)
})

test('llm/stream offloaded projection coexists with live image OCR and file hints in one rewrite', async (t) => {
  const bench = streamBench(t, { prefs: { deepseekServices: { ocr: true } }, vision: false })
  const content = [
    { type: 'image', offloaded: true, attachment: { attachmentId: 'sha256:old-1', mediaType: 'image/png', bytes: 1, width: 1, height: 1, name: 'old.png' } },
    { type: 'image', attachment: { attachmentId: 'sha256:live-1', mediaType: 'image/png', bytes: 1, width: 1, height: 1, name: 'live.png' } },
    { type: 'file', attachment: { attachmentId: 'sha256:doc-1', name: 'doc.pdf', bytes: 5 } },
  ]
  const messages = [
    { role: 'user', content },
    { role: 'assistant', content: [{ type: 'text', text: 'earlier reply' }] },
    { role: 'user', content: [{ type: 'text', text: 'again' }] },
  ]
  await bench.drain(bench.options(messages))
  const sent = bench.streamCalls.at(-1).messages[0].content
  assert.equal(sent[0].type, 'text')
  assert.match(sent[0].text, /delivered to you as an image on its original turn/, 'the offloaded image keeps the delivered wording')
  assert.equal(sent[1].type, 'text')
  assert.match(sent[1].text, /\[Image "live\.png"/, 'the live image still becomes its reading')
  assert.equal(sent[2].type, 'file', 'the file block still rides the request')
  assert.equal(sent[3].type, 'text')
  assert.match(sent[3].text, /attachment_id "sha256:doc-1"/, 'the file hint still lands')
})

test('llm/stream projects offloaded images carried by tool (read_image) messages in both answered and unanswered positions', async (t) => {
  const bench = streamBench(t)
  const toolResult = {
    role: 'tool',
    content: [
      { type: 'text', text: 'read_image result' },
      { type: 'image', offloaded: true, attachment: { attachmentId: 'sha256:tool-img-1', mediaType: 'image/png', bytes: 2, width: 5, height: 5, name: 'tool.png' } },
    ],
  }
  // Answered: an assistant message follows the tool message, so the image was
  // part of a turn the model already answered.
  const answered = [
    { role: 'user', content: [{ type: 'text', text: 'read it' }] },
    toolResult,
    { role: 'assistant', content: [{ type: 'text', text: 'it shows a diagram' }] },
    { role: 'user', content: [{ type: 'text', text: 'what color?' }] },
  ]
  assert.equal(await bench.drain(bench.options(answered)), false)
  const answeredText = bench.streamCalls.at(-1).messages[1].content[1]
  assert.equal(answeredText.type, 'text', 'the tool-carried offloaded image became text')
  assert.match(answeredText.text, /delivered to you as an image on its original turn/)
  assert.match(answeredText.text, /really seen and stays valid/)
  assert.doesNotMatch(answeredText.text, /omitted/i)

  // Unanswered: the tool message is the newest one, so no reply exists yet.
  const benchTwo = streamBench(t)
  const freshTool = {
    role: 'tool',
    content: [
      { type: 'image', offloaded: true, attachment: { attachmentId: 'sha256:tool-img-2', mediaType: 'image/png', bytes: 2, width: 5, height: 5, name: 'fresh.png' } },
    ],
  }
  assert.equal(await benchTwo.drain(benchTwo.options([
    { role: 'user', content: [{ type: 'text', text: 'look again' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'reading' }] },
    freshTool,
  ])), false)
  const unansweredText = benchTwo.streamCalls.at(-1).messages[2].content[0]
  assert.equal(unansweredText.type, 'text')
  assert.match(unansweredText.text, /is not included in this request: it was removed to fit request image limits/)
  assert.doesNotMatch(unansweredText.text, /delivered to you as an image/)
  assert.doesNotMatch(unansweredText.text, /omitted/i)
})

test('llm/stream never leaks the raw host path when processPathFromHostPath refuses it with undefined', async (t) => {
  // A remote/sandboxed fs answers undefined for a host file it cannot read:
  // the placeholder must fall back to the re-attach wording instead of naming
  // an unreachable host path the model would try to open.
  const bench = streamBench(t, {
    attachmentsService: { imageHostPath: () => '/host/private/seen.png' },
    fsService: { processPathFromHostPath: () => undefined },
  })
  const imageBlock = {
    type: 'image',
    offloaded: true,
    attachment: { attachmentId: 'sha256:refused-path', mediaType: 'image/png', bytes: 9, width: 3, height: 4, name: 'seen.png' },
  }
  const messages = [
    { role: 'user', content: [imageBlock] },
    { role: 'assistant', content: [{ type: 'text', text: 'saw it' }] },
    { role: 'user', content: [{ type: 'text', text: 'again' }] },
  ]
  await bench.drain(bench.options(messages))
  const text = bench.streamCalls.at(-1).messages[0].content[0].text
  assert.doesNotMatch(text, /\/host\/private\/seen\.png/, 'the unreachable host path must not leak into model-facing text')
  assert.match(text, /No readable copy of it is available here/)
  assert.match(text, /ask the user to attach the image again if it is needed/)
  assert.doesNotMatch(text, /omitted/i)
  // An fs service that maps the path still surfaces the mapped location.
  const mapped = streamBench(t, {
    attachmentsService: { imageHostPath: () => '/host/seen.png' },
    fsService: { processPathFromHostPath: path => path.replace('/host/', '/world/') },
  })
  await mapped.drain(mapped.options(messages))
  const mappedText = mapped.streamCalls.at(-1).messages[0].content[0].text
  assert.match(mappedText, /"\/world\/seen\.png"/, 'the mapped path, not the raw host path, reaches the model')
  assert.doesNotMatch(mappedText, /\/host\/seen\.png/)
})

test('llm/stream on a cold start resolves Bot ownership after rt.load() and still projects offloaded images', async (t) => {
  // Before rt.load() resolves, chat/group ownership is empty, so a synchronous
  // isBotSession answers false even for a real Bot session. The projection must
  // be decided after the load, not at listener entry.
  const bench = streamBench(t, { deferredOwnership: true })
  const imageBlock = {
    type: 'image',
    offloaded: true,
    attachment: { attachmentId: 'sha256:cold-1', mediaType: 'image/png', bytes: 1, width: 2, height: 2, name: 'cold.png' },
  }
  const messages = [
    { role: 'user', content: [imageBlock] },
    { role: 'assistant', content: [{ type: 'text', text: 'saw it' }] },
    { role: 'user', content: [{ type: 'text', text: 'next' }] },
  ]
  const nextUsed = await bench.drain(bench.options(messages))
  assert.equal(nextUsed, false, 'the offloaded Bot request is redispatched, not short-circuited to the route projection')
  assert.equal(bench.streamCalls.length, 1)
  const text = bench.streamCalls[0].messages[0].content[0].text
  assert.match(text, /delivered to you as an image on its original turn/)
  assert.doesNotMatch(text, /omitted/i)

  // A classic session on the same cold start still passes through untouched:
  // bot stays false after the load, so hinted === incoming and next() runs.
  const classic = streamBench(t, { deferredOwnership: true, bot: false })
  assert.equal(await classic.drain(classic.options(messages)), true, 'a classic session passes downstream untouched after the load')
  assert.equal(classic.streamCalls.length, 0)
})

test('formatOffloadedImageBlock drops degenerate dimensions, empty names, and never reads prototype extensions', () => {
  // Zero or non-number dimensions must not print "(0x0px, ...)".
  for (const [width, height] of [[0, 0], [0, 8], [null, 8], ['8', 8], [NaN, 8]]) {
    const attachment = { attachmentId: 'sha256:deg-1', mediaType: 'image/png', width, height, name: 'd.png' }
    const out = formatOffloadedImageBlock({ type: 'image', offloaded: true, attachment }, { deliveredEarlier: true, readonlyPath: '/p/d.png' })
    assert.doesNotMatch(out.text, /0x0px|NaN|undefined/, `width=${width} height=${height}`)
    assert.doesNotMatch(out.text, /px, image\/png/, `width=${width} height=${height}: degenerate dimensions drop the whole detail clause`)
  }
  // Positive finite dimensions still print.
  const good = formatOffloadedImageBlock(
    { type: 'image', offloaded: true, attachment: { attachmentId: 'sha256:deg-2', mediaType: 'image/png', width: 3, height: 4, name: 'd.png' } },
    { deliveredEarlier: true, readonlyPath: '/p/d.png' },
  )
  assert.match(good.text, /\(3x4px, image\/png\)/)
  // An empty or non-string name falls back to the bare attachment id.
  for (const name of ['', null, 7]) {
    const attachment = { attachmentId: 'sha256:deg-3', mediaType: 'image/png', width: 3, height: 4, name }
    const out = formatOffloadedImageBlock({ type: 'image', offloaded: true, attachment }, { deliveredEarlier: true })
    assert.match(out.text, /\[Image sha256:deg-3 was delivered/, `name=${String(name)}`)
  }
  // A prototype-member media type must not resolve to a prototype extension.
  const proto = formatOffloadedImageBlock(
    { type: 'image', offloaded: true, attachment: { attachmentId: 'sha256:deg-4', mediaType: 'toString', width: 3, height: 4, name: 'p.png' } },
    { deliveredEarlier: true, readonlyPath: '/p/p' },
  )
  assert.match(proto.text, /Copy it to a writable path before editing\./)
  assert.doesNotMatch(proto.text, /ending in/)
})

test('#3073: first-turn offloaded image never claims the model previously saw it after a text-only assistant reply', async (t) => {
  // Real DSH sequence for first-turn IMAGE_OFFLOAD_REQUIRED:
  //   seq 0: user/message carrying img0 (offloaded on turn 1 before any reply) and img1 (seen on turn 1, offloaded later)
  //   seq 1: image/offload targeting { seq: 0, imageIndexes: [0] } BEFORE any assistant/message
  //   seq 2: assistant/message (replied seeing only text + img1, never img0)
  //   seq 3: image/offload targeting { seq: 0, imageIndexes: [1] } AFTER the assistant/message
  //   seq 4: user/message (turn 2 follow-up)
  const img0 = {
    type: 'image',
    offloaded: true,
    attachment: { attachmentId: 'sha256:first-turn-off', mediaType: 'image/png', bytes: 10, width: 4, height: 4, name: 'unseen.png' },
  }
  const img1 = {
    type: 'image',
    offloaded: true,
    attachment: { attachmentId: 'sha256:seen-turn-one', mediaType: 'image/png', bytes: 10, width: 4, height: 4, name: 'seen.png' },
  }
  const userTurn1 = { role: 'user', content: [{ type: 'text', text: 'check both' }, img0, img1] }
  const assistantTurn1 = { role: 'assistant', content: [{ type: 'text', text: 'I could only see the second image' }] }
  const userTurn2 = { role: 'user', content: [{ type: 'text', text: 'what did the first one show?' }] }

  const events = [
    { seq: 0, type: 'user/message', data: userTurn1 },
    { seq: 1, type: 'image/offload', data: { targets: [{ seq: 0, imageIndexes: [0] }] } },
    { seq: 2, type: 'assistant/message', data: { message: assistantTurn1 } },
    { seq: 3, type: 'image/offload', data: { targets: [{ seq: 0, imageIndexes: [1] }] } },
    { seq: 4, type: 'user/message', data: userTurn2 },
  ]
  const derivedBySeq = new Map([
    [0, userTurn1],
    [2, assistantTurn1],
    [4, userTurn2],
  ])
  const session = {
    id: 's1',
    baseSeq: 0,
    seq: events.length,
    surface: { nodes: [0, 2, 4] },
    eventAt: seq => events[seq],
    deriveEventMessage: event => derivedBySeq.get(event.seq) ?? null,
  }

  const history = offloadedImageDeliveryHistory(session)
  assert.equal(history.get('0:0'), false, 'offloaded before first assistant reply -> never delivered inline')
  assert.equal(history.get('0:1'), true, 'offloaded after first assistant reply -> was delivered inline')

  const bench = streamBench(t, {
    attachmentsService: { imageHostPath: att => `/tmp/norm/${att.name}` },
    sessionsService: { get: id => (id === 's1' ? session : undefined) },
  })
  const messages = [userTurn1, assistantTurn1, userTurn2]
  const nextUsed = await bench.drain(bench.options(messages))
  assert.equal(nextUsed, false)
  assert.equal(bench.streamCalls.length, 1)

  const sentTurn1 = bench.streamCalls[0].messages[0].content
  assert.match(sentTurn1[1].text, /is not included in this request: it was removed to fit request image limits/)
  assert.doesNotMatch(sentTurn1[1].text, /was delivered to you as an image|really seen and stays valid/i)
  assert.match(sentTurn1[2].text, /was delivered to you as an image on its original turn/)
  assert.match(sentTurn1[2].text, /really seen and stays valid/)

  // Even when an upstream middleware shallow-clones the message object (e.g. secret redaction),
  // the block identity still resolves back to the session log so img0 never flips wording.
  const clonedMessages = [{ ...userTurn1, content: [...userTurn1.content] }, assistantTurn1, userTurn2]
  await bench.drain(bench.options(clonedMessages))
  const clonedSent = bench.streamCalls.at(-1).messages[0].content
  assert.equal(clonedSent[1].text, sentTurn1[1].text, 'first-turn-offloaded placeholder stays stable across turns and shallow message clones')
  assert.equal(clonedSent[2].text, sentTurn1[2].text)

  // Same contract for a tool/result image offloaded before the next assistant reply on turn 2.
  const toolImg = {
    type: 'image',
    offloaded: true,
    attachment: { attachmentId: 'sha256:tool-unseen', mediaType: 'image/png', bytes: 5, width: 2, height: 2, name: 'tool-unseen.png' },
  }
  const toolMsg = { role: 'tool', content: [toolImg] }
  const assistantTurn2 = { role: 'assistant', content: [{ type: 'text', text: 'could not see tool image' }] }
  const userTurn3 = { role: 'user', content: [{ type: 'text', text: 'retry?' }] }
  events.push(
    { seq: 5, type: 'tool/result', data: { message: toolMsg } },
    { seq: 6, type: 'image/offload', data: { targets: [{ seq: 5, imageIndexes: [0] }] } },
    { seq: 7, type: 'assistant/message', data: { message: assistantTurn2 } },
    { seq: 8, type: 'user/message', data: userTurn3 },
  )
  derivedBySeq.set(5, toolMsg)
  derivedBySeq.set(7, assistantTurn2)
  derivedBySeq.set(8, userTurn3)
  session.seq = events.length
  session.surface.nodes.push(5, 7, 8)

  await bench.drain(bench.options([userTurn1, assistantTurn1, userTurn2, toolMsg, assistantTurn2, userTurn3]))
  const sentTool = bench.streamCalls.at(-1).messages[3].content[0]
  assert.match(sentTool.text, /is not included in this request: it was removed to fit request image limits/)
  assert.doesNotMatch(sentTool.text, /was delivered to you as an image|really seen/i)

  // If tool-result compaction later replaces event seq 5 with a new seq (citing sourceEventSeqs: [5])
  // while keeping the offloaded image block, delivery history must carry across replacement seqs.
  const prunedToolMsg = { role: 'tool', content: [{ type: 'text', text: '[pruned]' }, { ...toolImg }] }
  events.push({ seq: 9, type: 'tool/result', surfaceOp: 'replace', sourceEventSeqs: [5], data: { message: prunedToolMsg } })
  derivedBySeq.set(9, prunedToolMsg)
  session.seq = events.length
  session.surface.nodes[session.surface.nodes.indexOf(5)] = 9

  await bench.drain(bench.options([userTurn1, assistantTurn1, userTurn2, prunedToolMsg, assistantTurn2, userTurn3]))
  const sentPrunedTool = bench.streamCalls.at(-1).messages[3].content[1]
  assert.match(sentPrunedTool.text, /is not included in this request: it was removed to fit request image limits/)
  assert.doesNotMatch(sentPrunedTool.text, /was delivered to you as an image|really seen/i)
})
