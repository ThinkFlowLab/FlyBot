import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { adapters } from '../src/host/im/platforms/index.js'
import { fakeContext } from './fake-ctx.js'

const fakeAdapter = ({ buttons = true, onSend } = {}) => {
  const sent = []
  const edited = []
  let nextMessage = 0
  const adapter = {
    id: 'fake',
    buttons,
    sent,
    edited,
    handlers: null,
    async check() { return { account: { id: 'bot1', name: '@testbot' } } },
    connect(_fields, _env, handlers) {
      adapter.handlers = handlers
      handlers.onStatus({ state: 'ready', account: { id: 'bot1', name: '@testbot' } })
      return {
        send: async (chat, body) => {
          const messageId = String(++nextMessage)
          sent.push({ chat, messageId, ...body })
          if (onSend !== undefined) await onSend({ chat, messageId, body })
          return { messageId }
        },
        edit: async (chat, messageId, body) => {
          edited.push({ chat, messageId, ...body })
        },
        typing: async () => {},
        stop: () => {},
      }
    },
  }
  return adapter
}

async function start({ platform = 'telegram', buttons = platform !== 'dingtalk', botId = 'v', callDetail, home, onSend } = {}) {
  const ownsHome = home === undefined
  if (ownsHome) {
    home = mkdtempSync(join(tmpdir(), 'dsb-im-privacy-'))
    const vaultDir = join(home, 'vault-work')
    mkdirSync(vaultDir, { recursive: true })
    const seed = {
      version: 1,
      mainBotIds: ['a'],
      bots: {
        a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
        v: { id: 'v', name: 'Vault', role: 'Private assistant', sessionId: 'v', private: true, workDir: vaultDir, createdAt: 2 },
      },
      rooms: {},
      agents: {},
      exchanges: [],
      exchangeTurns: {},
      questions: {},
      prefs: {},
      revision: 0,
    }
    writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
  }
  const ctx = fakeContext()
  const prompts = []
  const agents = new Map()
  const agentOf = (id) => {
    if (!agents.has(id)) {
      agents.set(id, {
        id,
        session: { id, header: {}, requestHeader: () => undefined },
        followup() {},
        steer() {},
        cancel() {},
        inbox: { nextStep: [], nextTurn: [], remove: () => false },
        async whenIdle() {},
      })
    }
    return agents.get(id)
  }
  const fireApprovals = (request, next) => [...(ctx.listeners.get('approval/request') ?? [])]
    .reduce((rest, listener) => () => listener(request, rest), next)().then(outcome => [outcome])
  const baseGet = ctx.get
  ctx.get = (name) => name === 'approval'
    ? { request: async request => (await fireApprovals(request, () => new Promise(() => {})))[0] }
    : baseGet(name)
  Object.assign(ctx, {
    llm: { listProviders: () => [] },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1' }), archiveSession: async () => {} },
    sessionController: {
      prompt: async (request) => {
        prompts.push(request)
        // Record the admission on the receiving session the way a live DSH Session
        // exposes it, so the real confirmSessionFlushed can verify durability.
        const session = agentOf(request.sessionId).session
        if (session !== undefined && !Array.isArray(session.promptEvents)) {
          session.promptEvents = []
          session.snapshotEvents = () => [...session.promptEvents]
        }
        session?.promptEvents.push({ type: 'user/message', data: { content: request.content, source: { kind: 'user', rpcId: request.requestId } } })
        return { ok: true }
      },
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
    },
    sessions: { flush: async () => true },
  })
  const imDurabilityGet = ctx.get
  ctx.get = name => (name === 'agents' ? agents : imDurabilityGet(name))
  const fake = fakeAdapter({ buttons, onSend })
  const real = adapters[platform]
  adapters[platform] = fake
  const rt = createRuntime(ctx, { home })
  if (callDetail !== undefined) rt.callDetail = callDetail
  const emitEvent = (sessionId, type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id: sessionId }, { type, data, time: Date.now() })
    }
  }
  let conn
  if (ownsHome) {
    const fields = platform === 'dingtalk'
      ? { clientId: 'cli-1', clientSecret: 'sec-1234' }
      : { token: 'tok-1234' }
    conn = await rt.imEndpoint('im-add', { platform, botId, fields })
    const one = rt.state.im.connections[conn.id]
    one.paired.push({ id: 'u1', name: 'U1', at: 1 }, { id: 'u2', name: 'U2', at: 1 })
    await rt.save()
  } else {
    await rt.load()
    conn = Object.values(rt.state.im.connections)[0]
  }

  const dm = (senderId, text, extra = {}) => fake.handlers.onMessage({
    chat: { key: `dm-${senderId}`, kind: 'direct', title: senderId },
    sender: { id: senderId, name: `User ${senderId}` },
    text,
    ...extra,
  })
  const imTurn = (sessionId = botId) => {
    const requestId = prompts.at(-1)?.requestId
    emitEvent(sessionId, 'turn/start', { turn: prompts.length })
    emitEvent(sessionId, 'user/message', { source: { kind: 'user', rpcId: requestId }, content: [{ type: 'text', text: 'from im' }] })
  }
  const fireToolExecute = (exec, next = async () => ({ ok: true })) => [...(ctx.listeners.get('tools/execute') ?? [])]
    .reduceRight((rest, listener) => () => listener(exec, rest), next)()
  const flush = async () => { await delay(20) }
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    adapters[platform] = real
    await ctx.dispose()
  }
  const stop = async () => {
    await close()
    if (ownsHome) rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
  return { ctx, rt, home, conn, fake, prompts, agentOf, fireApprovals, fireToolExecute, dm, imTurn, flush, close, stop }
}

const allImText = (fake) => [
  ...fake.sent.map(entry => `${entry.text ?? ''} ${JSON.stringify(entry.buttons ?? [])}`),
  ...fake.edited.map(entry => `${entry.text ?? ''} ${JSON.stringify(entry.buttons ?? [])}`),
].join('\n')

test('privacy approval leaks ZERO private reason/detail content to IM and sends only a buttonless notice', async (t) => {
  const s = await start({
    platform: 'telegram',
    botId: 'v',
    callDetail: () => ({ text: 'TOP_SECRET_DETAIL_TEXT_456', code: 'TOP_SECRET_CODE_789' }),
  })
  t.after(s.stop)
  await s.dm('u1', 'tell Chief my secret')
  s.imTurn('v')
  s.fake.sent.length = 0
  s.fake.edited.length = 0

  const pending = s.fireToolExecute({
    agent: s.agentOf('v'),
    name: 'message_bot',
    callId: 'call-priv-1',
    arguments: { to: 'Chief', message: 'TOP_SECRET_PRIVATE_PAYLOAD_123' },
  })
  await s.flush()
  // Also trigger diffCards() via save() to confirm the polling dispatch loop never leaks either.
  await s.rt.save()
  await s.flush()

  assert.equal(s.rt.approvalsView().length, 1, 'privacy approval is pending')
  const approvalId = s.rt.approvalsView()[0].id
  assert.equal(s.rt.isPrivacyApproval(approvalId), true)
  assert.equal('privacy' in s.rt.approvalsView()[0], false, 'public approvalsView shape stays unchanged')

  assert.equal(s.fake.sent.length, 1, 'only a single content-free notice is sent to IM')
  const notice = s.fake.sent[0]
  assert.match(notice.text, /Vault needs your approval — please review it on your computer or phone\./)
  assert.equal(notice.buttons, undefined, 'privacy notice must never carry allow/reject buttons')

  const combined = allImText(s.fake)
  assert.equal(combined.includes('TOP_SECRET_PRIVATE_PAYLOAD_123'), false, 'private payload must never reach IM')
  assert.equal(combined.includes('TOP_SECRET_DETAIL_TEXT_456'), false, 'detail.text must never reach IM')
  assert.equal(combined.includes('TOP_SECRET_CODE_789'), false, 'detail.code must never reach IM')
  assert.equal(combined.includes('message_bot'), false, 'tool name must not leak in privacy notice')

  // Completing locally settles the notice cleanly without leaking private content.
  s.rt.answerApproval(approvalId, 'reject')
  await assert.rejects(pending, /did not allow/)
  await s.flush()
  assert.equal(s.rt.approvalsView().length, 0)
  assert.equal(s.fake.edited.length, 1, 'local completion settles the IM notice')
  assert.equal(allImText(s.fake).includes('TOP_SECRET_PRIVATE_PAYLOAD_123'), false)
})

test('IM attempts to approve or reject a privacy approval (numeric reply, a: callback, p: callback, other chat) are hard-rejected', async (t) => {
  for (const platform of ['telegram', 'dingtalk']) {
    const s = await start({ platform, botId: 'v' })
    t.after(s.stop)
    await s.dm('u1', 'share private info')
    s.imTurn('v')
    s.fake.sent.length = 0
    s.prompts.length = 0

    let outcome
    const pending = s.rt.requestActionApproval(
      {
        agent: s.agentOf('v'),
        toolName: 'message_bot',
        privacy: true,
        reason: 'Let Vault send this to Chief?\n\nTOP_SECRET_PRIVATE_PAYLOAD_123',
        signal: new AbortController().signal,
      },
      { kind: 'privacy', arguments: { to: 'Chief', message: 'TOP_SECRET_PRIVATE_PAYLOAD_123' } },
    ).then((value) => { outcome = value })
    await s.flush()

    const approvalId = s.rt.approvalsView()[0].id
    assert.equal(s.fake.sent.length, 1)
    assert.equal(allImText(s.fake).includes('TOP_SECRET_PRIVATE_PAYLOAD_123'), false)

    // 1. Numeric replies ("1" and "2") must be hard-rejected and never resolve the approval.
    await s.dm('u1', '1')
    await s.flush()
    assert.equal(outcome, undefined, `${platform}: numeric "1" must not approve privacy gate`)
    assert.equal(s.rt.approvalsView().length, 1)
    assert.match(s.fake.sent.at(-1).text, /Privacy approvals must be completed on your computer or phone\./)
    assert.equal(s.prompts.length, 0, `${platform}: refused numeric "1" must not queue as a prompt`)

    await s.dm('u1', '2')
    await s.flush()
    assert.equal(outcome, undefined, `${platform}: numeric "2" must not reject privacy gate`)
    assert.equal(s.rt.approvalsView().length, 1)
    assert.match(s.fake.sent.at(-1).text, /Privacy approvals must be completed on your computer or phone\./)

    // 2. Direct button callbacks (a:<id>:allow, a:<id>:reject, p:<id>:allow, p:<id>:reject) must be hard-rejected.
    for (const payload of [
      `a:${approvalId}:allow`,
      `a:${approvalId}:reject`,
      `p:${approvalId}:allow`,
      `p:${approvalId}:reject`,
    ]) {
      await s.fake.handlers.onAction({
        chat: { key: 'dm-u1', kind: 'direct', title: 'U1' },
        sender: { id: 'u1', name: 'U1' },
        data: payload,
        messageId: 1,
      })
      await s.flush()
      assert.equal(outcome, undefined, `${platform}: callback ${payload} must not settle privacy approval`)
      assert.equal(s.rt.approvalsView().length, 1)
      assert.match(s.fake.sent.at(-1).text, /Privacy approvals must be completed on your computer or phone\./)
    }

    // 3. Another paired IM user sending the direct approval ID callback is also hard-rejected.
    await s.fake.handlers.onAction({
      chat: { key: 'dm-u2', kind: 'direct', title: 'U2' },
      sender: { id: 'u2', name: 'U2' },
      data: `a:${approvalId}:allow`,
      messageId: 1,
    })
    await s.flush()
    assert.equal(outcome, undefined, `${platform}: another IM user cannot approve privacy gate`)
    assert.equal(s.rt.approvalsView().length, 1)
    assert.match(s.fake.sent.at(-1).text, /Privacy approvals must be completed on your computer or phone\./)

    // 4. Local computer/phone completion still works cleanly.
    s.rt.answerApproval(approvalId, 'allow')
    await pending
    assert.equal(outcome, 'allowed-once')
    assert.equal(s.rt.approvalsView().length, 0)
    assert.equal(allImText(s.fake).includes('TOP_SECRET_PRIVATE_PAYLOAD_123'), false)
  }
})

const waitFor = async (check, { timeoutMs = 4000, stepMs = 15, label = 'condition was not reached' } = {}) => {
  const deadline = Date.now() + timeoutMs
  let value = await check()
  while (!value && Date.now() < deadline) {
    await delay(stepMs)
    value = await check()
  }
  assert.ok(value, label)
  return value
}

test('legacy persisted a:<privacyId> card in runtime state is still excluded from newestOpenCard and hard-rejected', async (t) => {
  const s = await start({ platform: 'telegram', botId: 'v' })
  let s2
  let s3
  // Node 24 runs t.after hooks FIFO: close every runtime opened on `s.home` BEFORE removing
  // the temp dir so SQLite / state files are not locked on Windows.
  t.after(async () => {
    await s3?.close()
    await s2?.close()
    await s.stop()
  })
  await s.dm('u1', 'hi')
  s.imTurn('v')
  s.fake.sent.length = 0

  let outcome
  const pending = s.rt.requestActionApproval(
    {
      agent: s.agentOf('v'),
      toolName: 'message_bot',
      privacy: true,
      reason: 'TOP_SECRET_PRIVATE_PAYLOAD_123',
      signal: new AbortController().signal,
    },
    { kind: 'privacy' },
  ).then((value) => { outcome = value })
  await s.flush()
  const approvalId = s.rt.approvalsView()[0].id

  // Wait for debounced IM runtime persistence and confirm only `p:` (never `a:`) is written.
  const runtimePath = join(s.home, 'im', `${s.conn.id}.json`)
  const raw = await waitFor(() => {
    try {
      const parsed = JSON.parse(readFileSync(runtimePath, 'utf8'))
      return parsed.cards?.[`p:${approvalId}`] !== undefined ? parsed : false
    } catch {
      return false
    }
  }, { label: 'privacy notice is persisted under p: prefix' })
  assert.equal(raw.cards[`a:${approvalId}`], undefined, 'no a: card is created for privacy approvals')

  // Simulate an upgraded host loading a legacy `a:<legacyId>` card entry containing sensitive
  // text from disk on an editable platform (Telegram), backed by a REAL SQLite coordDb privacy
  // wait row (no stubbing of `rt.isPrivacyApproval`).
  const legacyId = approvalId
  s.rt.answerApproval(approvalId, 'reject')
  await pending
  assert.equal(outcome, 'rejected')
  await s.close()

  const LEGACY_CANARY = 'LEGACY_PRIVATE_SECRET_999_MUST_NOT_RESEND'
  const V042_CANARY = 'V042_NO_SQLITE_PRIVATE_SECRET_888'
  const V042_UNPRIV_CANARY = 'V042_FORMERLY_PRIVATE_BOT_SECRET_777'
  const v042Id = 'v042-no-sqlite-appr-1'
  const v042UnprivId = 'v042-formerly-private-appr-2'
  // Simulate pre-upgrade runtime JSON (before `privacyCardsScrubbed` existed): includes both a
  // SQLite-backed privacy card, a v0.4.2 SQLite-less Private Bot card, AND a v0.4.2 card whose
  // Bot has since turned off private mode (`binding: 'bot:a'`).
  delete raw.privacyCardsScrubbed
  raw.cards[`a:${legacyId}`] = [{ chatKey: 'dm-u1', binding: 'bot:v', numbered: true, messageId: '99', text: `Vault needs approval: ${LEGACY_CANARY}` }]
  raw.cards[`a:${v042Id}`] = [{ chatKey: 'dm-u1', binding: 'bot:v', numbered: true, messageId: '100', text: `Vault needs approval: ${V042_CANARY}` }]
  raw.cards[`a:${v042UnprivId}`] = [{ chatKey: 'dm-u1', binding: 'bot:a', numbered: true, messageId: '101', text: `Former private bot approval: ${V042_UNPRIV_CANARY}` }]
  writeFileSync(runtimePath, JSON.stringify(raw))

  s2 = await start({ platform: 'telegram', buttons: true, botId: 'v', home: s.home })
  let answerApprovalCalls = 0
  const realAnswerApproval = s2.rt.answerApproval
  s2.rt.answerApproval = (...args) => { answerApprovalCalls += 1; return realAnswerApproval(...args) }
  await waitFor(() => s2.fake.handlers !== null, { label: 'reloaded IM adapter connected' })
  // Trigger a save so `settleGone()` -> `settledEdits()` runs against all three legacy cards.
  await s2.rt.save()
  await s2.flush()

  // Real SQLite lookup recognizes the already-settled privacy approval ID, and one-time upgrade
  // migration scrubs ALL pre-upgrade `a:` cards (even v0.4.2 SQLite-less cards whose Bot disabled
  // private mode) — ZERO canary leaks in sent, edited, or persisted runtime JSON.
  assert.equal(s2.rt.isPrivacyApproval(legacyId), true, 'real SQLite lookup must recognize settled privacy approval ID')
  assert.equal(s2.rt.isPrivacyApproval(v042Id), false, 'v0.4.2 card has no SQLite wait row')
  assert.equal(s2.rt.isPrivacyApproval(v042UnprivId), false, 'v0.4.2 formerly-private card has no SQLite wait row')
  assert.ok(s2.fake.edited.some(e => e.messageId === '100'), 'v0.4.2 Private Bot legacy card still receives a sanitized settled edit')
  assert.ok(s2.fake.edited.some(e => e.messageId === '101'), 'v0.4.2 formerly-private legacy card still receives a sanitized settled edit')
  for (const call of [...s2.fake.sent, ...s2.fake.edited]) {
    assert.ok(!String(call.text ?? '').includes(LEGACY_CANARY), `legacy private canary leaked via IM API: ${JSON.stringify(call)}`)
    assert.ok(!String(call.text ?? '').includes(V042_CANARY), `v0.4.2 private canary leaked via IM API: ${JSON.stringify(call)}`)
    assert.ok(!String(call.text ?? '').includes(V042_UNPRIV_CANARY), `v0.4.2 formerly-private canary leaked via IM API: ${JSON.stringify(call)}`)
  }
  const scrubbedRaw = await waitFor(() => {
    try {
      const textOnDisk = readFileSync(runtimePath, 'utf8')
      return !textOnDisk.includes(LEGACY_CANARY) && !textOnDisk.includes(V042_CANARY) && !textOnDisk.includes(V042_UNPRIV_CANARY) ? textOnDisk : false
    } catch {
      return false
    }
  }, { label: 'all legacy privacy canaries scrubbed from persisted IM runtime file' })
  assert.ok(!scrubbedRaw.includes(LEGACY_CANARY))
  assert.ok(!scrubbedRaw.includes(V042_CANARY))
  assert.ok(!scrubbedRaw.includes(V042_UNPRIV_CANARY))
  assert.equal(JSON.parse(scrubbedRaw).privacyCardsScrubbed, true, 'persistRuntime must write privacyCardsScrubbed flag')

  // Verify post-upgrade normal (non-privacy) approval cards survive a restart with their text
  // intact — including normal approvals bound to a Private Bot (`bot:v`).
  await s2.close()
  const postUpgradeParsed = JSON.parse(readFileSync(runtimePath, 'utf8'))
  assert.equal(postUpgradeParsed.privacyCardsScrubbed, true, 'closed runtime file keeps privacyCardsScrubbed flag')
  postUpgradeParsed.cards['a:post-upgrade-normal-1'] = [{ chatKey: 'dm-u1', binding: 'bot:a', numbered: true, messageId: '202', text: 'Chief wants to run echo post-upgrade-ok' }]
  postUpgradeParsed.cards['a:post-upgrade-private-bot-normal-1'] = [{ chatKey: 'dm-u1', binding: 'bot:v', numbered: true, messageId: '203', text: 'Vault wants to run echo private-bot-normal-ok' }]
  writeFileSync(runtimePath, JSON.stringify(postUpgradeParsed))

  s3 = await start({ platform: 'telegram', buttons: true, botId: 'v', home: s.home })
  await waitFor(() => s3.fake.handlers !== null, { label: 's3 IM adapter connected' })
  await s3.rt.save()
  await s3.flush()
  const normalEdit = s3.fake.edited.find(e => e.messageId === '202')
  assert.ok(normalEdit, 'post-upgrade normal approval card receives settled edit')
  assert.match(normalEdit.text, /echo post-upgrade-ok/, 'post-upgrade normal approval card text must survive restart')
  const privateBotNormalEdit = s3.fake.edited.find(e => e.messageId === '203')
  assert.ok(privateBotNormalEdit, 'post-upgrade Private Bot normal approval card receives settled edit')
  assert.match(privateBotNormalEdit.text, /echo private-bot-normal-ok/, 'post-upgrade Private Bot normal approval card text must survive restart')

  s3.fake.sent.length = 0
  s3.prompts.length = 0
  let s3AnswerCalls = 0
  const realS3Answer = s3.rt.answerApproval
  s3.rt.answerApproval = (...args) => { s3AnswerCalls += 1; return realS3Answer(...args) }

  // Direct callback `a:<legacyId>:allow` against the reloaded legacy `a:` card is hard-rejected.
  await s3.fake.handlers.onAction({
    chat: { key: 'dm-u1', kind: 'direct', title: 'U1' },
    sender: { id: 'u1', name: 'U1' },
    data: `a:${legacyId}:allow`,
    messageId: 99,
  })
  await s3.flush()
  assert.equal(s3AnswerCalls, 0, 'legacy a:<privacyId> callback must never call rt.answerApproval')
  assert.match(s3.fake.sent.at(-1).text, /Privacy approvals must be completed on your computer or phone\./)
})

test('fast desktop settlement while IM notice send is in-flight still edits the IM card once messageId arrives', async (t) => {
  let unblockSend
  let notifySendEntered
  const sendEntered = new Promise((resolve) => { notifySendEntered = resolve })
  const s = await start({
    platform: 'telegram',
    botId: 'v',
    onSend: async ({ body }) => {
      if (String(body.text ?? '').includes('Vault needs')) {
        notifySendEntered()
        await new Promise((resolve) => { unblockSend = resolve })
      }
    },
  })
  t.after(s.stop)
  await s.dm('u1', 'hi')
  s.imTurn('v')
  s.fake.sent.length = 0
  s.fake.edited.length = 0

  const pendingRace = s.rt.requestActionApproval(
    { agent: s.agentOf('v'), toolName: 'message_bot', privacy: true, reason: 'FAST_SETTLE_SECRET', signal: new AbortController().signal },
    { kind: 'privacy' },
  )
  await sendEntered
  const apprId = s.rt.approvalsView()[0].id
  // Settle on desktop BEFORE the platform send resolves with messageId.
  s.rt.answerApproval(apprId, 'allow')
  assert.equal(await pendingRace, 'allowed-once')
  await delay(60)
  assert.equal(s.fake.edited.length, 0, 'cannot edit before platform returns messageId')

  // Release the in-flight send; markCard must immediately edit the already-settled card.
  unblockSend()
  await waitFor(() => s.fake.edited.length >= 1, { label: 'in-flight privacy card edited after send completes' })
  assert.match(s.fake.edited[0].text, /answered/i)
  assert.ok(!s.fake.edited[0].text.includes('FAST_SETTLE_SECRET'))
})

test('newestOpenCard skips privacy approvals so numeric replies still answer an older open question instead', async (t) => {
  const s = await start({ platform: 'dingtalk', botId: 'v' })
  t.after(s.stop)
  await s.dm('u1', 'hi')
  s.imTurn('v')
  s.rt.state.questions.v = { id: 'q1', question: 'Pick one', options: [{ label: 'Alpha' }, { label: 'Beta' }] }
  await s.rt.save()
  await s.flush()

  let privacyOutcome
  const privacyPending = s.rt.requestActionApproval(
    {
      agent: s.agentOf('v'),
      toolName: 'message_bot',
      privacy: true,
      reason: 'TOP_SECRET_PRIVATE_PAYLOAD_123',
      signal: new AbortController().signal,
    },
    { kind: 'privacy' },
  ).then((value) => { privacyOutcome = value })
  await s.flush()
  const approvalId = s.rt.approvalsView()[0].id

  // "1" answers the older open question, NOT the newer privacy approval.
  await s.dm('u1', '1')
  await s.flush()
  assert.equal(s.rt.state.questions.v, undefined, 'older answerable question receives numeric reply')
  assert.equal(privacyOutcome, undefined, 'privacy approval stays untouched')
  assert.equal(s.rt.approvalsView().length, 1)

  // Now that only the privacy approval remains open, "1" is hard-rejected.
  await s.dm('u1', '1')
  await s.flush()
  assert.equal(privacyOutcome, undefined)
  assert.equal(s.rt.approvalsView().length, 1)
  assert.match(s.fake.sent.at(-1).text, /Privacy approvals must be completed on your computer or phone\./)

  s.rt.answerApproval(approvalId, 'reject')
  await privacyPending
  assert.equal(privacyOutcome, 'rejected')
})

test('normal (non-privacy) approvals in IM continue to send tool/reason/buttons and answer via button and numeric reply', async (t) => {
  // 1. Button platform (Telegram)
  const tg = await start({
    platform: 'telegram',
    botId: 'a',
    callDetail: () => ({ text: 'echo hello' }),
  })
  t.after(tg.stop)
  await tg.dm('u1', 'run check')
  tg.imTurn('a')
  tg.fake.sent.length = 0

  const tgPending = tg.fireApprovals(
    { agent: tg.agentOf('a'), toolName: 'bash', reason: 'run status check', signal: new AbortController().signal },
    () => new Promise(() => {}),
  )
  await tg.flush()

  assert.equal(tg.fake.sent.length, 1)
  const card = tg.fake.sent[0]
  assert.match(card.text, /bash/)
  assert.match(card.text, /run status check/)
  assert.match(card.text, /echo hello/)
  assert.ok(card.buttons?.some(button => button.data.endsWith(':allow')))
  const tgApprovalId = card.buttons[0].data.split(':')[1]
  await tg.fake.handlers.onAction({
    chat: { key: 'dm-u1', kind: 'direct', title: 'U1' },
    sender: { id: 'u1', name: 'U1' },
    data: `a:${tgApprovalId}:allow`,
    messageId: 1,
  })
  assert.equal((await tgPending)[0], 'allowed-once')

  // 2. Non-button platform (DingTalk numeric reply)
  const dt = await start({ platform: 'dingtalk', botId: 'a' })
  t.after(dt.stop)
  await dt.dm('u1', 'run check')
  dt.imTurn('a')
  dt.fake.sent.length = 0

  const dtPending = dt.fireApprovals(
    { agent: dt.agentOf('a'), toolName: 'bash', reason: 'run numeric check', signal: new AbortController().signal },
    () => new Promise(() => {}),
  )
  await dt.flush()

  assert.equal(dt.fake.sent.length, 1)
  assert.match(dt.fake.sent[0].text, /run numeric check/)
  await dt.dm('u1', '2')
  assert.equal((await dtPending)[0], 'rejected')
})
