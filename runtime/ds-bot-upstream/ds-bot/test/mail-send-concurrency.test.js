// Concurrency, transactional write-ahead durability, dispose safety, crash recovery,
// and public channel contract tests for mail-send-answer.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const { createRuntime } = await import('../index.js')
const { fakeContext } = await import('./fake-ctx.js')
const { mailSecretName } = await import('../src/host/connectors/mail/presets.js')
const { connectGmail, connectImap } = await import('../src/host/connectors/mail/transport.js')

const ACCOUNT_ADDRESS = 'sender@mail.test'
const ACCOUNT = {
  id: 'm1',
  address: ACCOUNT_ADDRESS,
  provider: 'other',
  auth: 'password',
  imap: { host: 'imap.mail.test', port: 993, secure: true },
  smtp: { host: 'smtp.mail.test', port: 465, secure: true },
}

const GMAIL_ADDRESS = 'sender@gmail.test'
const GMAIL_ACCOUNT = {
  id: 'g1',
  address: GMAIL_ADDRESS,
  provider: 'gmail',
  auth: 'google',
}

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 } },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  connectors: { mail: { accounts: { m1: ACCOUNT } } },
}

const makeHome = (extra = {}) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-mail-lock-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({ ...TEAM, ...extra }))
  return home
}

const readDiskState = home => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))

async function setupMailRuntime(t, { home = makeHome(), connect, mailFetch, mailModules, cleanupHome = true, captureRoutes = false } = {}) {
  const ctx = fakeContext()
  const routes = new Map()
  if (captureRoutes) {
    const origRegister = ctx.connection.fetch.register
    ctx.connection.fetch.register = (route) => {
      routes.set(route.path, route)
      return origRegister(route)
    }
  }
  const delivered = []
  const warnings = []
  const mailConfig = {}
  if (connect !== undefined) mailConfig.connect = connect
  if (mailFetch !== undefined) mailConfig.fetch = mailFetch
  if (mailModules !== undefined) mailConfig.modules = mailModules
  const rt = createRuntime(ctx, { home, github: false, mail: mailConfig })
  t.after(async () => {
    await ctx.dispose()
    if (cleanupHome) rmSync(home, { recursive: true, force: true })
  })
  await rt.load()
  await rt.secretEndpoint('secret-set', {
    name: mailSecretName(ACCOUNT_ADDRESS, 'PASSWORD'),
    value: 'APP-PASS',
    label: 'test',
  })
  rt.deliver = async (note) => {
    delivered.push(note)
  }
  const origWarn = rt.warn
  rt.warn = (...args) => {
    warnings.push(args)
    return origWarn?.(...args)
  }
  return { rt, ctx, home, delivered, warnings, routes }
}

async function createPendingCard(rt, args = {}) {
  const sendTool = rt.teamTools.find(d => d.name === 'mail_send')
  assert.ok(sendTool, 'mail_send tool must be registered')
  await sendTool.execute(
    { to: 'alice@example.test', subject: 'Quarterly Report', body: 'Initial body', ...args },
    { agent: { id: 'm1' }, callId: `call-${Date.now()}-${Math.random()}`, concludeTurn: () => {} },
  )
  const request = rt.state.mailRequests.m1.at(-1)
  assert.equal(request.status, 'pending')
  return request
}

test('concurrent double choice: send calls session.send strictly once and rejects the second caller', async (t) => {
  const sendStarted = Promise.withResolvers()
  const releaseSend = Promise.withResolvers()
  const sentPayloads = []
  const { rt, home, delivered } = await setupMailRuntime(t, {
    connect: async () => ({
      kind: 'imap',
      usable: true,
      async close() {},
      async send(payload) {
        sentPayloads.push(payload)
        sendStarted.resolve()
        await releaseSend.promise
      },
    }),
  })

  const request = await createPendingCard(rt)
  const first = rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'send' })
  await sendStarted.promise

  // During active send, status stays 'pending' with sendingAt set so clients never mislabel it Discarded.
  assert.equal(request.status, 'pending')
  assert.equal(typeof request.sendingAt, 'number')

  const second = rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'send' })
  await assert.rejects(second, err => err?.code === 'bot/conflict' && err?.status === 409)

  releaseSend.resolve()
  assert.equal(await first, true)

  assert.equal(sentPayloads.length, 1)
  assert.equal(request.status, 'sent')
  assert.equal(request.sendingAt, undefined)
  assert.equal(readDiskState(home).mailRequests.m1.find(r => r.id === request.id).status, 'sent')
  assert.equal(delivered.filter(n => n.role === 'mail').length, 1)
  assert.match(delivered[0].text, /The user sent "Quarterly Report"/)

  // A third call after completion is also rejected as already answered.
  await assert.rejects(
    rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'send' }),
    err => err?.code === 'bot/conflict' && err?.status === 409,
  )
  assert.equal(sentPayloads.length, 1)
})

test('concurrent double choice: send during connect() still calls session.send strictly once', async (t) => {
  const connectStarted = Promise.withResolvers()
  const releaseConnect = Promise.withResolvers()
  let sendCalls = 0
  const { rt } = await setupMailRuntime(t, {
    connect: async () => {
      connectStarted.resolve()
      await releaseConnect.promise
      return {
        kind: 'imap',
        usable: true,
        async close() {},
        async send() { sendCalls += 1 },
      }
    },
  })

  const request = await createPendingCard(rt)
  const first = rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'send' })
  await connectStarted.promise

  const second = rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'send' })
  await assert.rejects(second, err => err?.code === 'bot/conflict' && err?.status === 409)

  releaseConnect.resolve()
  assert.equal(await first, true)
  assert.equal(sendCalls, 1)
  assert.equal(request.status, 'sent')
})

test('concurrent choice: cancel while send is in flight is rejected without conflicting notifications', async (t) => {
  const sendStarted = Promise.withResolvers()
  const releaseSend = Promise.withResolvers()
  let sendCalls = 0
  const { rt, delivered } = await setupMailRuntime(t, {
    connect: async () => ({
      kind: 'imap',
      usable: true,
      async close() {},
      async send() {
        sendCalls += 1
        sendStarted.resolve()
        await releaseSend.promise
      },
    }),
  })

  const request = await createPendingCard(rt)
  const sendPromise = rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'send' })
  await sendStarted.promise

  await assert.rejects(
    rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'cancel' }),
    err => err?.code === 'bot/conflict' && err?.status === 409,
  )

  releaseSend.resolve()
  assert.equal(await sendPromise, true)

  assert.equal(sendCalls, 1)
  assert.equal(request.status, 'sent')
  const mailNotes = delivered.filter(n => n.role === 'mail')
  assert.equal(mailNotes.length, 1)
  assert.match(mailNotes[0].text, /The user sent/)
  assert.doesNotMatch(mailNotes[0].text, /Nothing was sent/)
})

test('concurrent choice: send while cancel save is in flight is rejected and never sends', async (t) => {
  const saveStarted = Promise.withResolvers()
  const releaseSave = Promise.withResolvers()
  let sendCalls = 0
  const { rt, delivered } = await setupMailRuntime(t, {
    connect: async () => ({
      kind: 'imap',
      usable: true,
      async close() {},
      async send() { sendCalls += 1 },
    }),
  })

  const request = await createPendingCard(rt)
  const origSave = rt.save
  let gateCancelSave = true
  rt.save = async (opts) => {
    if (gateCancelSave) {
      gateCancelSave = false
      saveStarted.resolve()
      await releaseSave.promise
    }
    return origSave(opts)
  }

  const cancelPromise = rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'cancel' })
  await saveStarted.promise

  await assert.rejects(
    rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'send' }),
    err => err?.code === 'bot/conflict' && err?.status === 409,
  )

  releaseSave.resolve()
  assert.equal(await cancelPromise, true)
  assert.equal(sendCalls, 0)
  assert.equal(request.status, 'canceled')
  assert.equal(delivered.filter(n => n.role === 'mail').length, 1)
  assert.match(delivered[0].text, /Nothing was sent/)
})

test('concurrent send with mutated body.fields is rejected and cannot drift the in-flight snapshot', async (t) => {
  const connectStarted = Promise.withResolvers()
  const releaseConnect = Promise.withResolvers()
  const sentPayloads = []
  const { rt, home } = await setupMailRuntime(t, {
    connect: async () => {
      connectStarted.resolve()
      await releaseConnect.promise
      return {
        kind: 'imap',
        usable: true,
        async close() {},
        async send(payload) { sentPayloads.push(payload) },
      }
    },
  })

  const request = await createPendingCard(rt, {
    to: 'original@example.test',
    subject: 'Original Subject',
    body: 'Original Body',
  })

  const first = rt.connectorEndpoint('mail-send-answer', {
    requestId: request.id,
    choice: 'send',
    fields: {
      to: 'intended@example.test',
      cc: 'cc-ok@example.test',
      subject: 'Intended Subject',
      body: 'Intended Body',
    },
  })
  await connectStarted.promise

  // A competing request tries to mutate fields and add an allow-recipient rule mid-flight.
  await assert.rejects(
    rt.connectorEndpoint('mail-send-answer', {
      requestId: request.id,
      choice: 'send',
      fields: {
        to: 'attacker@evil.test',
        cc: 'spy@evil.test',
        bcc: 'hidden@evil.test',
        subject: 'Tampered Subject',
        body: 'Tampered Body',
      },
      rule: 'allow-recipient',
    }),
    err => err?.code === 'bot/conflict' && err?.status === 409,
  )

  // Even direct external mutation of the request object while connect() is pending
  // cannot alter the immutable snapshot captured by the lock holder.
  request.to = 'mutated-externally@evil.test'
  request.subject = 'Mutated Externally'
  request.body = 'Mutated Body'

  releaseConnect.resolve()
  assert.equal(await first, true)

  assert.equal(sentPayloads.length, 1)
  assert.equal(sentPayloads[0].to, 'intended@example.test')
  assert.equal(sentPayloads[0].cc, 'cc-ok@example.test')
  assert.equal(sentPayloads[0].bcc, undefined)
  assert.equal(sentPayloads[0].subject, 'Intended Subject')
  assert.equal(sentPayloads[0].text, 'Intended Body')

  const persisted = readDiskState(home).mailRequests.m1.find(r => r.id === request.id)
  assert.equal(persisted.status, 'sent')
  assert.equal(persisted.to, 'intended@example.test')
  assert.equal(persisted.subject, 'Intended Subject')
  assert.equal(persisted.body, 'Intended Body')
  assert.deepEqual(rt.mailView().allowedRecipients, [])
})

test('write-ahead pending+sendingAt persists before session.send, reconciles to failed on crash-restart, and blocks re-send', async (t) => {
  const home = makeHome()
  t.after(() => rmSync(home, { recursive: true, force: true }))

  const sendEntered = Promise.withResolvers()
  const neverFinish = Promise.withResolvers()
  let firstRuntimeSends = 0

  const firstRun = await setupMailRuntime(t, {
    home,
    cleanupHome: false,
    connect: async () => ({
      kind: 'imap',
      usable: true,
      async close() {},
      async send() {
        firstRuntimeSends += 1
        sendEntered.resolve()
        await neverFinish.promise
      },
    }),
  })

  const request = await createPendingCard(firstRun.rt)
  const inFlight = firstRun.rt.connectorEndpoint('mail-send-answer', {
    requestId: request.id,
    choice: 'send',
    fields: { to: 'edited@example.test', subject: 'Edited Subject', body: 'Edited Body' },
    rule: 'allow-recipient',
  })
  await sendEntered.promise

  // Disk MUST already contain durable write-ahead pending + sendingAt (NOT 'sending'
  // which would mislabel as Discarded in client UI) and MUST NOT yet contain allowRule.
  const diskDuringSend = readDiskState(home)
  const reqDuringSend = diskDuringSend.mailRequests.m1.find(r => r.id === request.id)
  assert.equal(reqDuringSend.status, 'pending')
  assert.equal(typeof reqDuringSend.sendingAt, 'number')
  assert.equal(reqDuringSend.to, 'edited@example.test')
  assert.equal(reqDuringSend.subject, 'Edited Subject')
  assert.deepEqual(diskDuringSend.connectors?.mail?.allowedRecipients ?? [], [])
  assert.equal(firstRuntimeSends, 1)

  // Simulate abrupt process crash: dispose first runtime while send never completes,
  // then start a fresh runtime from the same home directory.
  await firstRun.ctx.dispose()
  neverFinish.resolve()
  await inFlight.catch(() => {})

  let secondRuntimeSends = 0
  const secondRun = await setupMailRuntime(t, {
    home,
    cleanupHome: false,
    connect: async () => ({
      kind: 'imap',
      usable: true,
      async close() {},
      async send() { secondRuntimeSends += 1 },
    }),
  })

  // Restarted runtime must settle the stranded pending+sendingAt record to 'failed' (never 'sending'/'canceled').
  const reloaded = secondRun.rt.state.mailRequests.m1.find(r => r.id === request.id)
  assert.equal(reloaded.status, 'failed')
  assert.equal(typeof reloaded.sendingAt, 'number')
  assert.equal(reloaded.error, 'Sending was interrupted before confirmation. Check your Sent folder before sending again.')
  assert.deepEqual(secondRun.rt.mailView().allowedRecipients, [])

  // Wait for background reconciled save to settle and verify disk also reflects 'failed'.
  await secondRun.rt.save()
  const diskAfterRestart = readDiskState(home).mailRequests.m1.find(r => r.id === request.id)
  assert.equal(diskAfterRestart.status, 'failed')
  assert.equal(diskAfterRestart.error, 'Sending was interrupted before confirmation. Check your Sent folder before sending again.')

  // Restarted runtime must reject both send and cancel on the reconciled record.
  await assert.rejects(
    secondRun.rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'send' }),
    err => err?.code === 'bot/conflict' && err?.status === 409,
  )
  await assert.rejects(
    secondRun.rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'cancel' }),
    err => err?.code === 'bot/conflict' && err?.status === 409,
  )
  assert.equal(secondRuntimeSends, 0)
})

test('defensive reconciliation in mail-send-answer settles stranded pending+sendingAt and blocks re-send', async (t) => {
  let sendCalls = 0
  const { rt, home } = await setupMailRuntime(t, {
    connect: async () => ({
      kind: 'imap',
      usable: true,
      async close() {},
      async send() { sendCalls += 1 },
    }),
  })

  const request = await createPendingCard(rt)
  // Simulate a stranded record injected without going through onAdopted.
  request.sendingAt = Date.now() - 5_000

  await assert.rejects(
    rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'send' }),
    err => err?.code === 'bot/conflict' && err?.status === 409,
  )
  assert.equal(sendCalls, 0)
  assert.equal(request.status, 'failed')
  assert.equal(request.error, 'Sending was interrupted before confirmation. Check your Sent folder before sending again.')
  assert.equal(readDiskState(home).mailRequests.m1.find(r => r.id === request.id).status, 'failed')
})

test('connect and resolveAttachments failures settle cleanly without calling session.send or leaking lock', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'dsb-mail-att-'))
  t.after(() => rmSync(workDir, { recursive: true, force: true }))
  const attFile = join(workDir, 'note.txt')
  writeFileSync(attFile, 'hello')

  let failConnect = true
  let sendCalls = 0
  const { rt, delivered } = await setupMailRuntime(t, {
    connect: async () => {
      if (failConnect) throw new Error('ECONNREFUSED smtp.mail.test')
      return {
        kind: 'imap',
        usable: true,
        async close() {},
        async send() { sendCalls += 1 },
      }
    },
  })
  rt.sessionFolder = () => workDir

  // 1. connect() failure before session.send: status is 'failed' (never sendingAt), lock released.
  const req1 = await createPendingCard(rt)
  assert.equal(await rt.connectorEndpoint('mail-send-answer', { requestId: req1.id, choice: 'send' }), true)
  assert.equal(req1.status, 'failed')
  assert.equal(req1.sendingAt, undefined)
  assert.match(String(req1.error), /ECONNREFUSED/)
  assert.equal(sendCalls, 0)
  assert.match(delivered.at(-1).text, /Nothing was sent/)
  assert.match(delivered.at(-1).text, /You can try mail_send again/)

  // 2. resolveAttachments() failure before session.send: file removed between mail_send and approval.
  failConnect = false
  const req2 = await createPendingCard(rt, { attachments: ['note.txt'] })
  rmSync(attFile)
  assert.equal(await rt.connectorEndpoint('mail-send-answer', { requestId: req2.id, choice: 'send' }), true)
  assert.equal(req2.status, 'failed')
  assert.equal(req2.sendingAt, undefined)
  assert.equal(sendCalls, 0)

  // 3. Subsequent retry via a fresh mail_send card succeeds cleanly.
  const req3 = await createPendingCard(rt)
  assert.equal(await rt.connectorEndpoint('mail-send-answer', { requestId: req3.id, choice: 'send' }), true)
  assert.equal(req3.status, 'sent')
  assert.equal(sendCalls, 1)
})

test('real store.js: write-ahead save failure leaves live state clean while an interleaved unrelated rt.save() succeeds without leaking sendingAt or allowRule', async (t) => {
  let sendCalls = 0
  const { rt, home } = await setupMailRuntime(t, {
    connect: async () => ({
      kind: 'imap',
      usable: true,
      async close() {},
      async send() { sendCalls += 1 },
    }),
  })

  const request = await createPendingCard(rt, { to: 'orig@example.test', subject: 'Orig', body: 'Orig body' })

  // Cross-platform deterministic fault injection into real store.js writeFile(temp, ...):
  // pause the write-ahead transaction in flight, queue an unrelated rt.save() while it is
  // suspended, then fail the write-ahead temp write with EIO.
  const realWriteFile = fsp.writeFile
  const writeEntered = Promise.withResolvers()
  const releaseWrite = Promise.withResolvers()
  let interceptWriteAhead = true
  fsp.writeFile = async (file, ...rest) => {
    if (interceptWriteAhead && String(file).startsWith(join(home, 'state.json'))) {
      interceptWriteAhead = false
      writeEntered.resolve()
      await releaseWrite.promise
      throw Object.assign(new Error('EIO injected write-ahead failure'), { code: 'EIO' })
    }
    return realWriteFile(file, ...rest)
  }
  syncBuiltinESMExports()
  t.after(() => {
    fsp.writeFile = realWriteFile
    syncBuiltinESMExports()
  })

  const failingSend = rt.connectorEndpoint('mail-send-answer', {
    requestId: request.id,
    choice: 'send',
    fields: { to: 'edited@example.test', subject: 'Edited', body: 'Edited body' },
    rule: 'allow-recipient',
  })
  await writeEntered.promise

  // Live state MUST already be clean while the write-ahead temp write is in flight.
  assert.equal(request.sendingAt, undefined)
  assert.equal(request.to, 'orig@example.test')
  assert.deepEqual(rt.mailView().allowedRecipients, [])

  // Genuinely interleave an unrelated real rt.save() while the failing write-ahead
  // transaction is still in flight on store.js's writing queue.
  rt.state.prefs = { ...rt.state.prefs, unrelatedFlag: 'clean' }
  const unrelatedSave = rt.save()

  releaseWrite.resolve()

  await assert.rejects(failingSend, err => err?.code === 'EIO')
  await unrelatedSave

  // Live in-memory state was NEVER dirtied by the failed transactional save.
  assert.equal(sendCalls, 0)
  assert.equal(request.status, 'pending')
  assert.equal(request.sendingAt, undefined)
  assert.equal(request.to, 'orig@example.test')
  assert.equal(request.subject, 'Orig')
  assert.equal(request.body, 'Orig body')
  assert.deepEqual(rt.mailView().allowedRecipients, [])

  // Disk MUST contain the interleaved unrelated save, and MUST NOT contain leaked
  // sendingAt, edited fields, or allowRule!
  const diskAfterUnrelatedSave = readDiskState(home)
  assert.equal(diskAfterUnrelatedSave.prefs?.unrelatedFlag, 'clean')
  const diskReq = diskAfterUnrelatedSave.mailRequests.m1.find(r => r.id === request.id)
  assert.equal(diskReq.status, 'pending')
  assert.equal(diskReq.sendingAt, undefined)
  assert.equal(diskReq.to, 'orig@example.test')
  assert.equal(diskReq.subject, 'Orig')
  assert.deepEqual(diskAfterUnrelatedSave.connectors?.mail?.allowedRecipients ?? [], [])

  // Retrying the exact same card now succeeds cleanly once storage writes succeed.
  assert.equal(
    await rt.connectorEndpoint('mail-send-answer', {
      requestId: request.id,
      choice: 'send',
      fields: { to: 'edited@example.test', subject: 'Edited', body: 'Edited body' },
      rule: 'allow-recipient',
    }),
    true,
  )
  assert.equal(sendCalls, 1)
  assert.equal(request.status, 'sent')
  assert.equal(request.sendingAt, undefined)
  assert.deepEqual(rt.mailView().allowedRecipients, ['edited@example.test'])
})

test('dispose() during connect() closes any late-returning session and never calls session.send()', async (t) => {
  const connectStarted = Promise.withResolvers()
  const releaseConnect = Promise.withResolvers()
  let sendCalls = 0
  let closeCalls = 0
  const { rt, ctx, home } = await setupMailRuntime(t, {
    connect: async () => {
      connectStarted.resolve()
      await releaseConnect.promise
      return {
        kind: 'imap',
        usable: true,
        async close() { closeCalls += 1 },
        async send() { sendCalls += 1 },
      }
    },
  })

  const request = await createPendingCard(rt)
  const pendingSend = rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'send' })
  await connectStarted.promise

  // Dispose connector while connect() is still in flight.
  await ctx.dispose()
  releaseConnect.resolve()

  await assert.rejects(pendingSend, /Mail connector is closed/)
  assert.equal(sendCalls, 0)
  assert.equal(closeCalls, 1, 'late-returning session must be closed immediately on dispose')
  assert.equal(request.status, 'pending')
  assert.equal(request.sendingAt, undefined)
  assert.equal(readDiskState(home).mailRequests.m1.find(r => r.id === request.id).sendingAt, undefined)
})

test('dispose() while write-ahead rt.save() is paused aborts commit and never calls Gmail session.send() even with no-op close()', async (t) => {
  const gmailSendRequests = []
  const home = makeHome({
    connectors: { mail: { accounts: { g1: GMAIL_ACCOUNT } } },
  })
  const { rt, ctx } = await setupMailRuntime(t, {
    home,
    mailFetch: async (url, init) => {
      if (String(url).includes('/messages/send')) gmailSendRequests.push({ url, init })
      return new Response(JSON.stringify({ id: 'gmail-msg-1' }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })
  await rt.secretEndpoint('secret-set', {
    name: mailSecretName(GMAIL_ADDRESS, 'TOKEN'),
    value: 'GMAIL-ACCESS-TOKEN',
    label: 'test',
  })

  const request = await createPendingCard(rt, { account: GMAIL_ADDRESS })
  const saveEntered = Promise.withResolvers()
  const releaseSave = Promise.withResolvers()
  const origSave = rt.save
  let pausedOnce = false
  rt.save = async (opts) => {
    if (opts?.required === true && !pausedOnce) {
      pausedOnce = true
      saveEntered.resolve()
      await releaseSave.promise
    }
    return origSave(opts)
  }

  const pendingSend = rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'send' })
  await saveEntered.promise

  // Dispose runtime while write-ahead rt.save() is paused (Gmail session.close() is a no-op).
  await ctx.dispose()
  releaseSave.resolve()

  await assert.rejects(pendingSend, /Mail connector is closed|cannot save|stopped|lock/i)
  assert.equal(gmailSendRequests.length, 0, 'Gmail transport send must never be called after dispose()')
  assert.equal(request.sendingAt, undefined, 'uncommitted write-ahead must not mutate live state')
  assert.equal(readDiskState(home).mailRequests.m1.find(r => r.id === request.id).sendingAt, undefined)
})

test('dispose() right after write-ahead save resolves still blocks Gmail session.send()', async (t) => {
  const gmailSendRequests = []
  const home = makeHome({
    connectors: { mail: { accounts: { g1: GMAIL_ACCOUNT } } },
  })
  const { rt, ctx } = await setupMailRuntime(t, {
    home,
    mailFetch: async (url, init) => {
      if (String(url).includes('/messages/send')) gmailSendRequests.push({ url, init })
      return new Response(JSON.stringify({ id: 'gmail-msg-2' }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })
  await rt.secretEndpoint('secret-set', {
    name: mailSecretName(GMAIL_ADDRESS, 'TOKEN'),
    value: 'GMAIL-ACCESS-TOKEN',
    label: 'test',
  })

  const request = await createPendingCard(rt, { account: GMAIL_ADDRESS })
  const origSave = rt.save
  let triggerDisposeAfterWrite = true
  rt.save = async (opts) => {
    const res = await origSave(opts)
    if (opts?.required === true && triggerDisposeAfterWrite) {
      triggerDisposeAfterWrite = false
      await ctx.dispose()
    }
    return res
  }

  await assert.rejects(
    rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'send' }),
    /Mail connector is closed/,
  )
  assert.equal(gmailSendRequests.length, 0, 'post-write-ahead dispose guard must prevent session.send()')
})

test('post-send rt.save failure keeps status sent in memory, retains write-ahead sendingAt on disk, and never reverts to pending', async (t) => {
  let sendCalls = 0
  const { rt, home, delivered, warnings } = await setupMailRuntime(t, {
    connect: async () => ({
      kind: 'imap',
      usable: true,
      async close() {},
      async send() { sendCalls += 1 },
    }),
  })

  const request = await createPendingCard(rt)
  const origSave = rt.save
  let requiredSaves = 0
  rt.save = async (opts) => {
    if (opts?.required === true) {
      requiredSaves += 1
      // First required save is the write-ahead pending+sendingAt commit; let it succeed.
      // Second required save is the post-send 'sent' commit; fail it.
      if (requiredSaves === 2) throw new Error('EIO post-send write failed')
    }
    return origSave(opts)
  }

  assert.equal(
    await rt.connectorEndpoint('mail-send-answer', {
      requestId: request.id,
      choice: 'send',
      rule: 'allow-recipient',
    }),
    true,
  )

  assert.equal(sendCalls, 1)
  assert.equal(request.status, 'sent', 'in-memory status must remain sent after external send succeeded')
  assert.equal(request.sendingAt, undefined)
  const diskReq = readDiskState(home).mailRequests.m1.find(r => r.id === request.id)
  assert.equal(diskReq.status, 'pending')
  assert.equal(typeof diskReq.sendingAt, 'number', 'disk must retain write-ahead sendingAt marker')
  assert.deepEqual(rt.mailView().allowedRecipients, [], 'unpersisted allowRule must not dirty live state on post-send save failure')
  assert.ok(warnings.some(args => String(args[0]).includes('saving final status failed')))
  assert.equal(delivered.filter(n => n.role === 'mail').length, 1)
  assert.match(delivered[0].text, /The user sent/)

  // Retrying the card cannot send a duplicate email.
  await assert.rejects(
    rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'send' }),
    err => err?.code === 'bot/conflict' && err?.status === 409,
  )
  assert.equal(sendCalls, 1)
})

test('uncertain session.send() failure does not install allowRule, keeps sendingAt, and warns Bot not to blindly resend', async (t) => {
  let sendCalls = 0
  const { rt, home, delivered } = await setupMailRuntime(t, {
    connect: async () => ({
      kind: 'imap',
      usable: true,
      async close() {},
      async send() {
        sendCalls += 1
        throw new Error('550 connection dropped after DATA')
      },
    }),
  })

  const request = await createPendingCard(rt, { to: 'bob@example.test', subject: 'Invoice #42' })
  assert.equal(
    await rt.connectorEndpoint('mail-send-answer', {
      requestId: request.id,
      choice: 'send',
      rule: 'allow-recipient',
    }),
    true,
  )

  assert.equal(sendCalls, 1)
  assert.equal(request.status, 'failed')
  assert.equal(typeof request.sendingAt, 'number', 'sendingAt must remain on failed post-dispatch record')
  assert.match(String(request.error), /550 connection dropped after DATA/)

  // Allow-rule MUST NOT be installed when session.send() threw!
  assert.deepEqual(rt.mailView().allowedRecipients, [])
  const disk = readDiskState(home)
  assert.deepEqual(disk.connectors?.mail?.allowedRecipients ?? [], [])
  const diskReq = disk.mailRequests.m1.find(r => r.id === request.id)
  assert.equal(diskReq.status, 'failed')
  assert.equal(typeof diskReq.sendingAt, 'number')

  // Bot notification MUST warn about uncertain delivery and MUST NOT tell the Bot to call mail_send again.
  const noteText = delivered.at(-1).text
  assert.match(noteText, /failed after dispatch started/i)
  assert.match(noteText, /Delivery cannot be confirmed/i)
  assert.match(noteText, /Sent folder/i)
  assert.doesNotMatch(noteText, /You can try mail_send again/i)

  // A subsequent mail_send to bob@example.test must still show a confirmation card (not auto-send).
  let concluded = false
  const sendTool = rt.teamTools.find(d => d.name === 'mail_send')
  await sendTool.execute(
    { to: 'bob@example.test', subject: 'Follow-up', body: 'Checking' },
    { agent: { id: 'm1' }, callId: 'call-followup', concludeTurn: () => { concluded = true } },
  )
  assert.equal(concluded, true, 'must still require confirmation card after uncertain failed send')
  assert.equal(sendCalls, 1)

  // Same card cannot be re-submitted after session.send threw.
  await assert.rejects(
    rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'send' }),
    err => err?.code === 'bot/conflict' && err?.status === 409,
  )
  assert.equal(sendCalls, 1)
})

test('uncertain session.send() failure when post-error save also fails still marks status failed in memory', async (t) => {
  let sendCalls = 0
  let failNextStateWrite = false
  const { rt, home, warnings } = await setupMailRuntime(t, {
    connect: async () => ({
      kind: 'imap',
      usable: true,
      async close() {},
      async send() {
        sendCalls += 1
        // Make real store.js post-error save fail deterministically without chmod.
        failNextStateWrite = true
        throw new Error('ETIMEDOUT after DATA')
      },
    }),
  })
  const realWriteFile = fsp.writeFile
  fsp.writeFile = async (file, ...rest) => {
    if (failNextStateWrite && String(file).startsWith(join(home, 'state.json'))) {
      failNextStateWrite = false
      throw Object.assign(new Error('EIO post-error state write failed'), { code: 'EIO' })
    }
    return realWriteFile(file, ...rest)
  }
  syncBuiltinESMExports()
  t.after(() => {
    fsp.writeFile = realWriteFile
    syncBuiltinESMExports()
  })

  const request = await createPendingCard(rt)
  assert.equal(
    await rt.connectorEndpoint('mail-send-answer', {
      requestId: request.id,
      choice: 'send',
      rule: 'allow-recipient',
    }),
    true,
  )

  assert.equal(sendCalls, 1)
  assert.equal(request.status, 'failed')
  assert.equal(typeof request.sendingAt, 'number')
  assert.deepEqual(rt.mailView().allowedRecipients, [])
  assert.ok(warnings.some(args => String(args[0]).includes('saving failed status also failed')))
  // Disk still holds the write-ahead pending+sendingAt record so restart reconciles to failed.
  const diskReq = readDiskState(home).mailRequests.m1.find(r => r.id === request.id)
  assert.equal(diskReq.status, 'pending')
  assert.equal(typeof diskReq.sendingAt, 'number')
})

test('mail_send pruning with 20 active/sending requests never evicts or cancels any sending request', async (t) => {
  const { rt } = await setupMailRuntime(t, {
    connect: async () => ({
      kind: 'imap',
      usable: true,
      async close() {},
      async send() {},
    }),
  })

  // Seed 20 active write-ahead sending requests (pending + sendingAt).
  const sendingIds = []
  rt.state.mailRequests = { m1: [] }
  for (let i = 0; i < 20; i += 1) {
    const id = `sending-${i}`
    sendingIds.push(id)
    rt.state.mailRequests.m1.push({
      id,
      sessionId: 'm1',
      account: 'm1',
      to: `user${i}@example.test`,
      cc: '',
      bcc: '',
      subject: `Sending #${i}`,
      body: 'Body',
      attachments: [],
      status: 'pending',
      askedAt: 1000 + i,
      sendingAt: 2000 + i,
    })
  }

  // Create a 21st card via mail_send: must NOT prune or cancel any of the 20 sending requests.
  const nextCard = await createPendingCard(rt, { subject: 'Card 21' })
  const list = rt.state.mailRequests.m1
  assert.equal(list.length, 21)
  for (const id of sendingIds) {
    const entry = list.find(item => item.id === id)
    assert.ok(entry, `sending request ${id} must not be pruned`)
    assert.equal(entry.status, 'pending', `sending request ${id} must not be canceled`)
    assert.equal(typeof entry.sendingAt, 'number')
  }
  assert.equal(nextCard.status, 'pending')

  // Even when a settled entry IS present, only the settled entry is pruned while all sending entries survive.
  list.unshift({
    id: 'settled-old',
    sessionId: 'm1',
    account: 'm1',
    to: 'done@example.test',
    cc: '',
    bcc: '',
    subject: 'Already Sent',
    body: 'Done',
    attachments: [],
    status: 'sent',
    askedAt: 1,
    settledAt: 2,
  })
  await createPendingCard(rt, { subject: 'Card 22' })
  assert.equal(list.some(item => item.id === 'settled-old'), false, 'settled entry should be pruned first')
  for (const id of sendingIds) {
    assert.ok(list.some(item => item.id === id), `sending request ${id} must still survive pruning`)
  }
})

test('read-only mode rejects upfront and cancel save failure leaves live state clean without notifying Bot', async (t) => {
  let connectCalls = 0
  const { rt, home, delivered } = await setupMailRuntime(t, {
    connect: async () => {
      connectCalls += 1
      return { kind: 'imap', usable: true, async close() {}, async send() {} }
    },
  })

  const request = await createPendingCard(rt, { to: 'keep@example.test', subject: 'Keep' })

  // 1. Read-only mode rejects upfront before lock/mutation/connect.
  const origReadOnly = rt.readOnly
  rt.readOnly = () => 'Another DS Bot window is open'
  await assert.rejects(
    rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'send', fields: { to: 'x@y.test' } }),
    err => err?.code === 'bot/read-only' && /Another DS Bot window/.test(err.message),
  )
  assert.equal(connectCalls, 0)
  assert.equal(request.status, 'pending')
  assert.equal(request.to, 'keep@example.test')
  rt.readOnly = origReadOnly

  // 2. Real store.js cancel save failure leaves status/rules clean and does not notify Bot.
  const realWriteFile = fsp.writeFile
  let failCancelWrite = true
  fsp.writeFile = async (file, ...rest) => {
    if (failCancelWrite && String(file).startsWith(join(home, 'state.json'))) {
      failCancelWrite = false
      throw Object.assign(new Error('EIO cancel write failed'), { code: 'EIO' })
    }
    return realWriteFile(file, ...rest)
  }
  syncBuiltinESMExports()
  t.after(() => {
    fsp.writeFile = realWriteFile
    syncBuiltinESMExports()
  })
  await assert.rejects(
    rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'cancel', rule: 'allow-recipient' }),
    err => err?.code === 'EIO',
  )

  assert.equal(request.status, 'pending')
  assert.equal(request.settledAt, undefined)
  assert.deepEqual(rt.mailView().allowedRecipients, [])
  assert.equal(delivered.filter(n => n.role === 'mail').length, 0)

  // 3. Subsequent cancel retry succeeds once save works (and still never applies allow-recipient).
  assert.equal(await rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'cancel', rule: 'allow-recipient' }), true)
  assert.equal(request.status, 'canceled')
  assert.deepEqual(rt.mailView().allowedRecipients, [])
  assert.equal(delivered.filter(n => n.role === 'mail').length, 1)
  assert.match(delivered[0].text, /Nothing was sent/)
})

test('a new mail_send card while an earlier approval is in connect() does not cancel the in-flight card', async (t) => {
  const connectStarted = Promise.withResolvers()
  const releaseConnect = Promise.withResolvers()
  const sentSubjects = []
  const { rt } = await setupMailRuntime(t, {
    connect: async () => {
      connectStarted.resolve()
      await releaseConnect.promise
      return {
        kind: 'imap',
        usable: true,
        async close() {},
        async send(payload) { sentSubjects.push(payload.subject) },
      }
    },
  })

  const firstReq = await createPendingCard(rt, { subject: 'In-Flight Mail' })
  const sending = rt.connectorEndpoint('mail-send-answer', { requestId: firstReq.id, choice: 'send' })
  await connectStarted.promise

  // Bot creates a second send card while the first card is still in connect().
  const secondReq = await createPendingCard(rt, { subject: 'Next Mail' })
  assert.equal(firstReq.status, 'pending', 'in-flight request must not be canceled by a new mail_send')
  assert.equal(secondReq.status, 'pending')

  releaseConnect.resolve()
  assert.equal(await sending, true)
  assert.equal(firstReq.status, 'sent')
  assert.deepEqual(sentSubjects, ['In-Flight Mail'])
  assert.equal(secondReq.status, 'pending')
})

test('public channel route returns bot/conflict and bot/read-only envelopes for mail-send-answer', async (t) => {
  const sendStarted = Promise.withResolvers()
  const releaseSend = Promise.withResolvers()
  let sendCalls = 0
  const { rt, routes } = await setupMailRuntime(t, {
    captureRoutes: true,
    connect: async () => ({
      kind: 'imap',
      usable: true,
      async close() {},
      async send() {
        sendCalls += 1
        sendStarted.resolve()
        await releaseSend.promise
      },
    }),
  })

  const apiRoute = routes.get('/api/bot')
  assert.ok(apiRoute, 'POST /api/bot channel route must be registered')
  const postChannel = async (endpoint, payload) => {
    const res = await apiRoute.fetch(new Request('http://127.0.0.1/api/bot', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint, payload }),
    }))
    assert.equal(res.status, 200)
    return res.json()
  }

  const request = await createPendingCard(rt)

  // 1. Read-only mode returns { ok: false, error: { code: 'bot/read-only', ... } } over the public channel.
  const origReadOnly = rt.readOnly
  rt.readOnly = () => 'Another DS Bot window holds the team'
  const readOnlyRes = await postChannel('mail-send-answer', { requestId: request.id, choice: 'send' })
  assert.equal(readOnlyRes.ok, false)
  assert.equal(readOnlyRes.error.code, 'bot/read-only')
  assert.match(readOnlyRes.error.message, /Another DS Bot window/)
  assert.equal(sendCalls, 0)
  rt.readOnly = origReadOnly

  // 2. Concurrent call while first send is in flight returns { ok: false, error: { code: 'bot/conflict', ... } }.
  const firstPromise = postChannel('mail-send-answer', { requestId: request.id, choice: 'send' })
  await sendStarted.promise

  const conflictInFlight = await postChannel('mail-send-answer', { requestId: request.id, choice: 'send' })
  assert.equal(conflictInFlight.ok, false)
  assert.equal(conflictInFlight.error.code, 'bot/conflict')

  releaseSend.resolve()
  const firstRes = await firstPromise
  assert.deepEqual(firstRes, { ok: true, value: true })
  assert.equal(sendCalls, 1)

  // 3. Re-submitting an already-answered card via rt.channelCall also returns bot/conflict.
  const conflictSettled = await rt.channelCall('mail-send-answer', { requestId: request.id, choice: 'send' })
  assert.equal(conflictSettled.ok, false)
  assert.equal(conflictSettled.error.code, 'bot/conflict')
  assert.equal(sendCalls, 1)
})


test('P1-1: choice: cancel never applies permission-expanding allow-recipient or no-draft rules', async (t) => {
  let sendCalls = 0
  const { rt, home } = await setupMailRuntime(t, {
    connect: async () => ({
      kind: 'imap',
      usable: true,
      async close() {},
      async send() { sendCalls += 1 },
    }),
  })

  const req1 = await createPendingCard(rt, { to: 'never-allow@example.test', subject: 'Cancel Allow' })
  assert.equal(
    await rt.connectorEndpoint('mail-send-answer', {
      requestId: req1.id,
      choice: 'cancel',
      rule: 'allow-recipient',
    }),
    true,
  )
  assert.equal(req1.status, 'canceled')
  assert.deepEqual(rt.mailView().allowedRecipients, [])
  assert.deepEqual(readDiskState(home).connectors?.mail?.allowedRecipients ?? [], [])

  const req2 = await createPendingCard(rt, { to: 'never-nodraft@example.test', subject: 'Cancel NoDraft' })
  assert.equal(
    await rt.connectorEndpoint('mail-send-answer', {
      requestId: req2.id,
      choice: 'cancel',
      rule: 'no-draft',
    }),
    true,
  )
  assert.equal(req2.status, 'canceled')
  assert.deepEqual(rt.mailView().noDraftFor, [])
  assert.deepEqual(readDiskState(home).connectors?.mail?.noDraftFor ?? [], [])

  // Next mail_send to the same recipient MUST still require confirmation (never auto-send).
  let concluded = false
  const sendTool = rt.teamTools.find(d => d.name === 'mail_send')
  await sendTool.execute(
    { to: 'never-allow@example.test', subject: 'Follow-up', body: 'Still needs card' },
    { agent: { id: 'm1' }, callId: 'call-after-cancel', concludeTurn: () => { concluded = true } },
  )
  assert.equal(concluded, true)
  assert.equal(sendCalls, 0)
})

test('P1-2: concurrent mail-rule-set(removeRecipient) racing sent + allow-recipient between stage and commit is never overwritten', async (t) => {
  let sendCalls = 0
  const { rt, home } = await setupMailRuntime(t, {
    connect: async () => ({
      kind: 'imap',
      usable: true,
      async close() {},
      async send() { sendCalls += 1 },
    }),
  })

  // Create the pending card first, then pre-allow alice & bob so we prove both:
  // (a) mail-rule-set does not mutate live memory before commit, and
  // (b) sent + allow-recipient racing removeRecipient between stage and commit never re-adds alice.
  const request = await createPendingCard(rt, { to: 'alice@example.test', subject: 'Race Allow vs Revoke' })
  await rt.connectorEndpoint('mail-rule-set', { addRecipient: 'alice@example.test, bob@example.test' })
  assert.deepEqual(rt.mailView().allowedRecipients, ['alice@example.test', 'bob@example.test'])

  // Pause Phase 4's state.json writeFile strictly between stage() and commit()
  // (write #1 is Phase 2 write-ahead pending+sendingAt; write #2 is Phase 4 sent+allow-recipient).
  const realWriteFile = fsp.writeFile
  const phase4WritePaused = Promise.withResolvers()
  const releasePhase4Write = Promise.withResolvers()
  let stateWrites = 0
  fsp.writeFile = async (file, ...rest) => {
    if (String(file).startsWith(join(home, 'state.json'))) {
      stateWrites += 1
      if (stateWrites === 2) {
        phase4WritePaused.resolve()
        await releasePhase4Write.promise
      }
    }
    return realWriteFile(file, ...rest)
  }
  syncBuiltinESMExports()
  t.after(() => {
    fsp.writeFile = realWriteFile
    syncBuiltinESMExports()
  })

  const sendPromise = rt.connectorEndpoint('mail-send-answer', {
    requestId: request.id,
    choice: 'send',
    rule: 'allow-recipient',
  })
  await phase4WritePaused.promise

  // While Phase 4 (sent + allow-recipient) is between stage() and commit(), revoke alice@example.test!
  const revokePromise = rt.connectorEndpoint('mail-rule-set', { removeRecipient: 'alice@example.test' })
  // Because mail-rule-set is transactional, it must NOT mutate live memory before its own commit().
  assert.deepEqual(rt.mailView().allowedRecipients, ['alice@example.test', 'bob@example.test'])

  releasePhase4Write.resolve()
  const [sendRes, ruleView] = await Promise.all([sendPromise, revokePromise])

  assert.equal(sendRes, true)
  assert.equal(sendCalls, 1)
  assert.equal(request.status, 'sent')
  assert.equal(request.sendingAt, undefined)
  assert.deepEqual(ruleView.allowedRecipients, ['bob@example.test'])
  assert.deepEqual(rt.mailView().allowedRecipients, ['bob@example.test'])

  const disk = readDiskState(home)
  assert.equal(disk.mailRequests.m1.find(r => r.id === request.id).status, 'sent')
  assert.deepEqual(disk.connectors?.mail?.allowedRecipients, ['bob@example.test'])

  // Also test concurrent mail-rule-set({ botId: 'm1', noDraft: false }) racing sent + no-draft.
  const noDraftReq = await createPendingCard(rt, { to: 'carol@example.test', subject: 'Race NoDraft vs Revoke' })
  const ndPaused = Promise.withResolvers()
  const ndRelease = Promise.withResolvers()
  let ndWrites = 0
  fsp.writeFile = async (file, ...rest) => {
    if (String(file).startsWith(join(home, 'state.json'))) {
      ndWrites += 1
      if (ndWrites === 2) {
        ndPaused.resolve()
        await ndRelease.promise
      }
    }
    return realWriteFile(file, ...rest)
  }
  syncBuiltinESMExports()
  const ndSend = rt.connectorEndpoint('mail-send-answer', {
    requestId: noDraftReq.id,
    choice: 'send',
    rule: 'no-draft',
  })
  await ndPaused.promise
  const ndRevoke = rt.connectorEndpoint('mail-rule-set', { botId: 'm1', noDraft: false })
  ndRelease.resolve()
  await Promise.all([ndSend, ndRevoke])
  assert.equal(noDraftReq.status, 'sent')
  assert.deepEqual(rt.mailView().noDraftFor, [])
  assert.deepEqual(readDiskState(home).connectors?.mail?.noDraftFor ?? [], [])

  // Also verify transactional rollback when mail-rule-set save fails: live memory must stay unchanged.
  let failRuleWrite = true
  fsp.writeFile = async (file, ...rest) => {
    if (failRuleWrite && String(file).startsWith(join(home, 'state.json'))) {
      failRuleWrite = false
      throw Object.assign(new Error('EIO mail-rule-set failed'), { code: 'EIO' })
    }
    return realWriteFile(file, ...rest)
  }
  syncBuiltinESMExports()
  await assert.rejects(
    rt.connectorEndpoint('mail-rule-set', { addRecipient: 'uncommitted@example.test' }),
    err => err?.code === 'EIO',
  )
  assert.deepEqual(rt.mailView().allowedRecipients, ['bob@example.test'])
})

test('P1-3: dispose() during connectGmail MIME build aborts send before POST /messages/send', async (t) => {
  const gmailSendRequests = []
  const mimeStarted = Promise.withResolvers()
  const releaseMime = Promise.withResolvers()

  class PausedMailComposer {
    compile() {
      return {
        build: async () => {
          mimeStarted.resolve()
          return await releaseMime.promise
        },
      }
    }
  }

  const home = makeHome({
    connectors: { mail: { accounts: { g1: GMAIL_ACCOUNT } } },
  })
  const { rt, ctx } = await setupMailRuntime(t, {
    home,
    mailModules: { MailComposer: PausedMailComposer },
    mailFetch: async (url, init) => {
      if (String(url).includes('/messages/send')) gmailSendRequests.push({ url, init })
      return new Response(JSON.stringify({ id: 'gmail-should-not-send' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
  })
  await rt.secretEndpoint('secret-set', {
    name: mailSecretName(GMAIL_ADDRESS, 'TOKEN'),
    value: 'GMAIL-ACCESS-TOKEN',
    label: 'test',
  })

  const request = await createPendingCard(rt, { account: GMAIL_ADDRESS, subject: 'Paused MIME' })
  const pendingSend = rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'send' })

  // Wait until real connectGmail.send() is paused inside MIME generation.
  await mimeStarted.promise

  // Dispose runtime while MIME build is paused: must abort Gmail session before POST /messages/send.
  await ctx.dispose()
  releaseMime.resolve(Buffer.from('From: sender@gmail.test\r\nTo: alice@example.test\r\nSubject: Paused MIME\r\n\r\nBody'))

  await pendingSend.catch(() => {})
  assert.equal(gmailSendRequests.length, 0, 'POST /messages/send must never fire after dispose() during MIME build')
})

test('P1-3: connectGmail close() during 401 token refresh aborts before retry POST /messages/send', async () => {
  const sendAttempts = []
  const refreshStarted = Promise.withResolvers()
  const releaseRefresh = Promise.withResolvers()

  const session = connectGmail(GMAIL_ACCOUNT, {
    token: () => 'TOKEN',
    fetch: async (url, init) => {
      sendAttempts.push({ url: String(url), aborted: init?.signal?.aborted === true })
      return new Response(JSON.stringify({ error: { code: 401 } }), { status: 401 })
    },
    refresh: async () => {
      refreshStarted.resolve()
      await releaseRefresh.promise
      return true
    },
  })

  const sending = session.send({ to: 'alice@example.test', subject: '401 Race', text: 'Body' })
  await refreshStarted.promise
  assert.equal(sendAttempts.length, 1)

  await session.close()
  releaseRefresh.resolve()

  await assert.rejects(sending, err => err?.code === 'bot/mail-closed')
  assert.equal(sendAttempts.length, 1, '401 retry POST /messages/send must not execute after close()')
})

test('P1-4: real store.js removing state.lock in onSaved right after write-ahead save blocks session.send()', async (t) => {
  let sendCalls = 0
  let closeCalls = 0
  const { rt, home } = await setupMailRuntime(t, {
    connect: async () => ({
      kind: 'imap',
      usable: true,
      async close() { closeCalls += 1 },
      async send() { sendCalls += 1 },
    }),
  })

  const request = await createPendingCard(rt, { to: 'lease@example.test', subject: 'Lease Check' })

  // Remove state.lock synchronously inside store.js's onSaved right after the write-ahead
  // save finishes. rt.readOnly() still returns undefined here, while teamWriteAccess() /
  // assertTeamWriteLease() immediately detect lock loss.
  let observedReadOnlyAfterLockLoss
  let observedWriteAccessAfterLockLoss
  let dropLockOnNextSave = true
  const offSaved = rt.onSaved(() => {
    if (!dropLockOnNextSave) return
    dropLockOnNextSave = false
    rmSync(join(home, 'state.lock'), { force: true })
    observedReadOnlyAfterLockLoss = rt.readOnly()
    observedWriteAccessAfterLockLoss = rt.teamWriteAccess()
  })
  t.after(() => offSaved())

  await assert.rejects(
    rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'send' }),
    err => err?.code === 'ELOCKLOST',
  )

  assert.equal(observedReadOnlyAfterLockLoss, undefined, 'readOnly() alone lags behind lock file removal')
  assert.equal(observedWriteAccessAfterLockLoss, undefined, 'teamWriteAccess() immediately detects lock loss')
  assert.equal(sendCalls, 0, 'session.send() must NOT be called after write lease is lost')
  assert.equal(closeCalls, 1, 'session must be closed when write lease check fails before send')
})

test('P2-1: onAdopted reloading state.mailRequests mid-send reconciles the adopted live record cleanly', async (t) => {
  for (const mode of ['sent', 'failed']) {
    const sendStarted = Promise.withResolvers()
    const releaseSend = Promise.withResolvers()
    const { rt, home } = await setupMailRuntime(t, {
      connect: async () => ({
        kind: 'imap',
        usable: true,
        async close() {},
        async send() {
          sendStarted.resolve()
          await releaseSend.promise
          if (mode === 'failed') throw new Error('550 mid-send transport error')
        },
      }),
    })

    const originalRequest = await createPendingCard(rt, {
      to: `adopted-${mode}@example.test`,
      subject: `Adopted Mid-Send ${mode}`,
    })

    const sendPromise = rt.connectorEndpoint('mail-send-answer', {
      requestId: originalRequest.id,
      choice: 'send',
      rule: 'allow-recipient',
    })
    await sendStarted.promise

    // While session.send() is in flight, trigger a real store.js adopt() by writing an
    // external edit to state.json, removing state.lock, and calling rt.refresh().
    // store.adopt() replaces state.mailRequests with fresh JSON objects and fires onAdopted ->
    // reconcileStrandedMailSends(), which skips originalRequest.id because it is in flight.
    const onDisk = readDiskState(home)
    onDisk.prefs = { ...(onDisk.prefs ?? {}), externalTouch: `mid-send-${mode}` }
    writeFileSync(join(home, 'state.json'), JSON.stringify(onDisk))
    rmSync(join(home, 'state.lock'), { force: true })
    await rt.refresh()

    const adoptedRequest = rt.state.mailRequests.m1.find(r => r.id === originalRequest.id)
    assert.ok(adoptedRequest, 'adopted mail request must exist in reloaded state')
    assert.notEqual(adoptedRequest, originalRequest, 'adopt() must have replaced the request object reference')
    assert.equal(adoptedRequest.status, 'pending')
    assert.equal(typeof adoptedRequest.sendingAt, 'number')

    releaseSend.resolve()
    assert.equal(await sendPromise, true)

    // The newly adopted live record MUST be settled (never left stuck at pending + sendingAt).
    const liveAfter = rt.state.mailRequests.m1.find(r => r.id === originalRequest.id)
    const diskAfter = readDiskState(home).mailRequests.m1.find(r => r.id === originalRequest.id)
    if (mode === 'sent') {
      assert.equal(liveAfter.status, 'sent')
      assert.equal(liveAfter.sendingAt, undefined)
      assert.equal(diskAfter.status, 'sent')
      assert.equal(diskAfter.sendingAt, undefined)
      // External adoption/lease change mid-send must drop stale permission-expanding rules.
      assert.deepEqual(rt.mailView().allowedRecipients, [])
      assert.deepEqual(readDiskState(home).connectors?.mail?.allowedRecipients ?? [], [])
    } else {
      assert.equal(liveAfter.status, 'failed')
      assert.equal(typeof liveAfter.sendingAt, 'number')
      assert.match(String(liveAfter.error), /550 mid-send transport error/)
      assert.equal(diskAfter.status, 'failed')
      assert.match(String(diskAfter.error), /550 mid-send transport error/)
      assert.deepEqual(rt.mailView().allowedRecipients, [])
    }
  }
})

test('P2-2: transactional rt.save that omits commit throws and aborts before session.send()', async (t) => {
  let sendCalls = 0
  const { rt } = await setupMailRuntime(t, {
    connect: async () => ({
      kind: 'imap',
      usable: true,
      async close() {},
      async send() { sendCalls += 1 },
    }),
  })

  const request = await createPendingCard(rt, { to: 'nocommit@example.test', subject: 'No Commit Stub' })

  // Stub rt.save with a plain async no-op that ignores transactional { stage, beforeCommit, commit }.
  rt.save = async () => {}

  await assert.rejects(
    rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'send' }),
    /Transactional state save did not commit/,
  )
  assert.equal(sendCalls, 0, 'session.send() must never run when transactional rt.save omits commit')
  assert.equal(request.status, 'pending')
  assert.equal(request.sendingAt, undefined)

  await assert.rejects(
    rt.connectorEndpoint('mail-rule-set', { addRecipient: 'nocommit@example.test' }),
    /Transactional state save did not commit/,
  )
  assert.deepEqual(rt.mailView().allowedRecipients, [])
})

test('R4 P1-1: external adoption removing an allowed recipient mid-send settles sent without re-adding the revoked rule', async (t) => {
  const sendStarted = Promise.withResolvers()
  const releaseSend = Promise.withResolvers()
  let sendCalls = 0
  const { rt, home } = await setupMailRuntime(t, {
    connect: async () => ({
      kind: 'imap',
      usable: true,
      async close() {},
      async send() {
        sendCalls += 1
        sendStarted.resolve()
        await releaseSend.promise
        return { messageId: '<r4-p1-1@mail.test>' }
      },
    }),
  })

  // Create card first (so mail_send shows a card), then allow alice & bob on disk.
  const request = await createPendingCard(rt, { to: 'alice@example.test', subject: 'Revoked Externally' })
  await rt.connectorEndpoint('mail-rule-set', { addRecipient: 'alice@example.test, bob@example.test' })
  assert.deepEqual(rt.mailView().allowedRecipients, ['alice@example.test', 'bob@example.test'])

  const sendPromise = rt.connectorEndpoint('mail-send-answer', {
    requestId: request.id,
    choice: 'send',
    rule: 'allow-recipient',
  })
  await sendStarted.promise

  // External host edits state.json to revoke alice@example.test (keeping bob@example.test)
  // while this send is paused, then this host adopts that external state.
  const onDisk = readDiskState(home)
  onDisk.connectors.mail.allowedRecipients = ['bob@example.test']
  writeFileSync(join(home, 'state.json'), JSON.stringify(onDisk))
  rmSync(join(home, 'state.lock'), { force: true })
  await rt.refresh()
  assert.deepEqual(rt.mailView().allowedRecipients, ['bob@example.test'])

  releaseSend.resolve()
  assert.equal(await sendPromise, true)
  assert.equal(sendCalls, 1)

  const liveReq = rt.state.mailRequests.m1.find(r => r.id === request.id)
  assert.equal(liveReq.status, 'sent')
  assert.equal(liveReq.sendingAt, undefined)
  assert.deepEqual(rt.mailView().allowedRecipients, ['bob@example.test'])

  const diskAfter = readDiskState(home)
  assert.equal(diskAfter.mailRequests.m1.find(r => r.id === request.id).status, 'sent')
  assert.deepEqual(diskAfter.connectors?.mail?.allowedRecipients, ['bob@example.test'])
})

test('R4 P1-1: lease rotation without external state change drops stale allow-recipient in beforeCommit while still settling sent', async (t) => {
  let sendCalls = 0
  const { rt, home } = await setupMailRuntime(t, {
    connect: async () => ({
      kind: 'imap',
      usable: true,
      async close() {},
      async send() {
        sendCalls += 1
        return { messageId: '<r4-p1-1-lease@mail.test>' }
      },
    }),
  })

  const request = await createPendingCard(rt, { to: 'stale-lease@example.test', subject: 'Lease Rotated' })

  // Pause Phase 4's writeFile between stage() and beforeCommit(), then remove & reclaim
  // state.lock via rt.refresh() (same state.json stamp -> no adopt, but new lockLeaseSerial).
  const realWriteFile = fsp.writeFile
  const phase4Paused = Promise.withResolvers()
  const releasePhase4 = Promise.withResolvers()
  let stateWrites = 0
  fsp.writeFile = async (file, ...rest) => {
    if (String(file).startsWith(join(home, 'state.json'))) {
      stateWrites += 1
      if (stateWrites === 2) {
        phase4Paused.resolve()
        await releasePhase4.promise
      }
    }
    return realWriteFile(file, ...rest)
  }
  syncBuiltinESMExports()
  t.after(() => {
    fsp.writeFile = realWriteFile
    syncBuiltinESMExports()
  })

  const sendPromise = rt.connectorEndpoint('mail-send-answer', {
    requestId: request.id,
    choice: 'send',
    rule: 'allow-recipient',
  })
  await phase4Paused.promise

  // Rotate the lock lease (same file stamp -> no adopt, only lockLeaseSerial advances).
  rmSync(join(home, 'state.lock'), { force: true })
  await rt.refresh()

  releasePhase4.resolve()
  assert.equal(await sendPromise, true)
  assert.equal(sendCalls, 1)

  const liveReq = rt.state.mailRequests.m1.find(r => r.id === request.id)
  assert.equal(liveReq.status, 'sent')
  assert.equal(liveReq.sendingAt, undefined)
  assert.deepEqual(rt.mailView().allowedRecipients, [])
  const diskAfter = readDiskState(home)
  assert.equal(diskAfter.mailRequests.m1.find(r => r.id === request.id).status, 'sent')
  assert.equal(diskAfter.mailRequests.m1.find(r => r.id === request.id).sendingAt, undefined)
  assert.deepEqual(diskAfter.connectors?.mail?.allowedRecipients ?? [], [])
})

test('R4 P1-2: connectImap close() tears down SMTP synchronously before IMAP logout() and abort listener stays active after verify', { timeout: 10_000 }, async (t) => {
  const nodemailer = await import('nodemailer')
  const waitWithTimeout = (promise, ms, message) => {
    let timer
    return Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms)
        timer.unref?.()
      }),
    ]).finally(() => clearTimeout(timer))
  }

  for (const mode of ['close-while-logout-blocked', 'signal-abort-after-verify']) {
    const dataSeen = Promise.withResolvers()
    const sendSocketClosed = Promise.withResolvers()
    let connections = 0
    let bodyAccepted = false
    let bodyBytes = 0
    const openSockets = new Set()

    const server = createServer((socket) => {
      connections += 1
      const connNo = connections
      openSockets.add(socket)
      socket.on('error', () => {})
      socket.on('close', () => {
        openSockets.delete(socket)
        if (connNo === 2) sendSocketClosed.resolve()
      })
      socket.write('220 mock SMTP\r\n')
      let buf = ''
      let inBody = false
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        let end
        while ((end = buf.indexOf('\r\n')) !== -1) {
          const line = buf.slice(0, end)
          buf = buf.slice(end + 2)
          if (inBody) {
            if (line === '.') {
              inBody = false
              bodyAccepted = true
              socket.write('250 queued\r\n')
            } else {
              bodyBytes += line.length
            }
          } else if (line.toUpperCase() === 'DATA') {
            // Pause right before sending 354 so abort/close happens before body transmission.
            dataSeen.resolve({ socket, allow354: () => { if (!socket.destroyed) { inBody = true; socket.write('354 go ahead\r\n') } } })
          } else if (line.toUpperCase().startsWith('QUIT')) {
            socket.end('221 bye\r\n')
          } else {
            socket.write('250 OK\r\n')
          }
        }
      })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const logoutGate = Promise.withResolvers()
    t.after(() => {
      logoutGate.resolve()
      for (const s of openSockets) s.destroy()
      server.close()
    })

    let logoutCalled = false
    class FakeImapFlow extends EventEmitter {
      usable = false
      closed = false
      async connect() { this.usable = true }
      close() { this.closed = true; this.usable = false; this.emit('close') }
      async logout() {
        logoutCalled = true
        await logoutGate.promise
        this.close()
      }
    }

    const controller = new AbortController()
    const session = await connectImap(
      {
        address: 'sender@mail.test',
        imap: { host: '127.0.0.1', port: 1, secure: false },
        smtp: { host: '127.0.0.1', port: server.address().port, secure: false },
      },
      {
        password: 'pw',
        signal: controller.signal,
        modules: { ImapFlow: FakeImapFlow, nodemailer },
      },
    )

    const sending = session.send({
      to: 'recipient@example.test',
      subject: `Abort test ${mode}`,
      text: 'Secret body that must never be accepted',
    })
    // Attach rejection handler immediately so synchronous socket teardown never triggers unhandledRejection.
    const sendRejected = assert.rejects(sending)
    const { allow354 } = await dataSeen.promise

    if (mode === 'close-while-logout-blocked') {
      // close() awaits blocked imap.logout(), yet SMTP socket MUST be torn down synchronously first!
      const closing = session.close()
      assert.equal(logoutCalled, true, 'imap.logout() should have started')
      assert.equal(session.usable, false, 'session must be marked unusable synchronously in close()')

      // SMTP socket MUST close before logoutGate is released!
      await waitWithTimeout(sendSocketClosed.promise, 2000, 'SMTP socket waited for imap.logout()')
      allow354()
      await sendRejected
      assert.equal(bodyAccepted, false, 'SMTP server must NOT accept message body when close() runs before 354')
      assert.equal(bodyBytes, 0)

      logoutGate.resolve()
      await closing
    } else {
      // Abort signal AFTER verify() completed must still fire and tear down active SMTP socket immediately.
      controller.abort(new Error('Connector disposed'))
      assert.equal(session.usable, false)
      await waitWithTimeout(sendSocketClosed.promise, 2000, 'SMTP socket did not close on post-verify abort')
      allow354()
      await sendRejected
      assert.equal(bodyAccepted, false, 'SMTP server must NOT accept message body when signal aborts before 354')
      assert.equal(bodyBytes, 0)
    }
  }
})

test('R4 P1-3: losing state.lock during Gmail MIME build aborts before POST /messages/send and before 401 retry', async (t) => {
  // Part A: mail-send-answer with Gmail PausedMailComposer, removing state.lock mid-MIME build.
  const gmailSendRequests = []
  const mimeStarted = Promise.withResolvers()
  const releaseMime = Promise.withResolvers()

  class PausedMailComposer {
    compile() {
      return {
        build: async () => {
          mimeStarted.resolve()
          return await releaseMime.promise
        },
      }
    }
  }

  const home = makeHome({
    connectors: { mail: { accounts: { g1: GMAIL_ACCOUNT } } },
  })
  const { rt } = await setupMailRuntime(t, {
    home,
    mailModules: { MailComposer: PausedMailComposer },
    mailFetch: async (url, init) => {
      if (String(url).includes('/messages/send')) gmailSendRequests.push({ url: String(url), init })
      return new Response(JSON.stringify({ id: 'gmail-must-not-send' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
  })
  await rt.secretEndpoint('secret-set', {
    name: mailSecretName(GMAIL_ADDRESS, 'TOKEN'),
    value: 'GMAIL-ACCESS-TOKEN',
    label: 'test',
  })

  const request = await createPendingCard(rt, { account: GMAIL_ADDRESS, subject: 'Lease Loss During MIME' })
  const pendingSend = rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'send' })

  await mimeStarted.promise
  // Remove state.lock while MIME build is paused: write lease is now lost.
  rmSync(join(home, 'state.lock'), { force: true })
  releaseMime.resolve(Buffer.from('From: sender@gmail.test\r\nTo: alice@example.test\r\nSubject: Lease Loss\r\n\r\nBody'))

  await assert.rejects(pendingSend, err => err?.code === 'ELOCKLOST')
  assert.equal(gmailSendRequests.length, 0, '0 POST /messages/send calls when state.lock is lost during MIME build')

  // Part B: Gmail 401 retry checks assertBeforeDispatch right before retry fetch.
  const retryAttempts = []
  let leaseValid = true
  const session = connectGmail(GMAIL_ACCOUNT, {
    token: () => 'TOKEN',
    fetch: async (url) => {
      retryAttempts.push(String(url))
      return new Response(JSON.stringify({ error: { code: 401 } }), { status: 401 })
    },
    refresh: async () => {
      // Simulate lease loss occurring while OAuth token refresh was in flight.
      leaseValid = false
      return true
    },
  })
  await assert.rejects(
    session.send(
      { to: 'alice@example.test', subject: '401 Lease Loss', text: 'Body' },
      {
        assertBeforeDispatch: () => {
          if (!leaseValid) throw Object.assign(new Error('lease lost'), { code: 'ELOCKLOST' })
        },
      },
    ),
    err => err?.code === 'ELOCKLOST',
  )
  assert.equal(retryAttempts.length, 1, '401 retry POST /messages/send must not execute after lease loss')
  await session.close()

  // Part C: connectImap send() checks assertBeforeDispatch right before smtp.sendMail.
  let sendMailCalls = 0
  class OkImap extends EventEmitter {
    usable = false
    async connect() { this.usable = true }
    close() { this.usable = false; this.emit('close') }
    async logout() { this.close() }
  }
  const fakeSmtp = new EventEmitter()
  fakeSmtp.verify = async () => {}
  fakeSmtp.close = () => {}
  fakeSmtp.sendMail = async () => { sendMailCalls += 1; return { messageId: '<x>' } }
  const imapSession = await connectImap(ACCOUNT, {
    password: 'pw',
    modules: { ImapFlow: OkImap, nodemailer: { createTransport: () => fakeSmtp } },
  })
  await assert.rejects(
    imapSession.send(
      { to: 'alice@example.test', subject: 'IMAP Lease Loss', text: 'Body' },
      {
        assertBeforeDispatch: () => {
          throw Object.assign(new Error('lease lost'), { code: 'ELOCKLOST' })
        },
      },
    ),
    err => err?.code === 'ELOCKLOST',
  )
  assert.equal(sendMailCalls, 0, 'smtp.sendMail must not be called when assertBeforeDispatch throws')
  await imapSession.close()
})

test('R4 P2-1: external state update arriving during settlement save adopts as sent (not failed) using knownSendOutcomes', async (t) => {
  let sendCalls = 0
  const { rt, home } = await setupMailRuntime(t, {
    connect: async () => ({
      kind: 'imap',
      usable: true,
      async close() {},
      async send() {
        sendCalls += 1
        return { messageId: '<sent-during-adopt@mail.test>' }
      },
    }),
  })

  const request = await createPendingCard(rt, { to: 'settle-adopt@example.test', subject: 'Adopted During Settlement' })

  // Pause Phase 4's writeFile (write #2; write #1 is Phase 2 write-ahead pending+sendingAt).
  const realWriteFile = fsp.writeFile
  const phase4WritePaused = Promise.withResolvers()
  const releasePhase4Write = Promise.withResolvers()
  let stateWrites = 0
  fsp.writeFile = async (file, ...rest) => {
    if (String(file).startsWith(join(home, 'state.json'))) {
      stateWrites += 1
      if (stateWrites === 2) {
        phase4WritePaused.resolve()
        await releasePhase4Write.promise
      }
    }
    return realWriteFile(file, ...rest)
  }
  syncBuiltinESMExports()
  t.after(() => {
    fsp.writeFile = realWriteFile
    syncBuiltinESMExports()
  })

  const adopted = Promise.withResolvers()
  const offAdopted = rt.onAdopted(() => adopted.resolve())
  t.after(() => offAdopted())

  const sendPromise = rt.connectorEndpoint('mail-send-answer', {
    requestId: request.id,
    choice: 'send',
    rule: 'allow-recipient',
  })
  await phase4WritePaused.promise

  // Simulate an external edit to state.json arriving while Phase 4's settlement write is
  // in flight: disk still holds the Phase 2 write-ahead pending+sendingAt copy plus an
  // external preference change (and external empty allowedRecipients).
  const externalState = readDiskState(home)
  assert.equal(externalState.mailRequests.m1.find(r => r.id === request.id).status, 'pending')
  assert.equal(typeof externalState.mailRequests.m1.find(r => r.id === request.id).sendingAt, 'number')
  externalState.prefs = { ...externalState.prefs, externalDuringSettlement: true }
  writeFileSync(join(home, 'state.json'), JSON.stringify(externalState))

  // Release Phase 4's write: store.js detects the external change, triggers adoptAfterReclaim(),
  // and fails Phase 4's save with ELOCKLOST. mail-send-answer finishes & releases
  // inFlightSendRequests; then adoptAfterReclaim() fires onAdopted -> reconcileStrandedMailSends().
  releasePhase4Write.resolve()
  assert.equal(await sendPromise, true)
  assert.equal(sendCalls, 1)

  // Wait for store.js's queued adoption and subsequent reconciled save to finish.
  await adopted.promise
  await rt.save()

  const liveAfter = rt.state.mailRequests.m1.find(r => r.id === request.id)
  assert.equal(liveAfter.status, 'sent', 'adopted record for an already-succeeded send MUST settle to sent, not failed')
  assert.equal(liveAfter.sendingAt, undefined)
  assert.equal(liveAfter.error, undefined)
  assert.equal(rt.state.prefs?.externalDuringSettlement, true)
  assert.deepEqual(rt.mailView().allowedRecipients, [], 'stale allow-recipient must not be applied after adoption')

  const diskAfter = readDiskState(home)
  const diskReq = diskAfter.mailRequests.m1.find(r => r.id === request.id)
  assert.equal(diskReq.status, 'sent')
  assert.equal(diskReq.sendingAt, undefined)
  assert.equal(diskReq.error, undefined)
  assert.equal(diskAfter.prefs?.externalDuringSettlement, true)
  assert.deepEqual(diskAfter.connectors?.mail?.allowedRecipients ?? [], [])

  // Part B: Phase 4 settlement save fails (e.g. EIO) so mail-send-answer exits and releases
  // inFlightSendRequests while disk still holds pending+sendingAt. A subsequent external
  // adoption fires onAdopted -> reconcileStrandedMailSends(), which MUST settle to 'sent'
  // (NOT 'failed') via knownSendOutcomes.
  const request2 = await createPendingCard(rt, { to: 'post-exit-adopt@example.test', subject: 'Adopted After Exit' })
  let failSettleWrites = 0
  fsp.writeFile = async (file, ...rest) => {
    if (String(file).startsWith(join(home, 'state.json'))) {
      failSettleWrites += 1
      if (failSettleWrites === 2) {
        throw Object.assign(new Error('EIO transient settlement write error'), { code: 'EIO' })
      }
    }
    return realWriteFile(file, ...rest)
  }
  syncBuiltinESMExports()

  assert.equal(
    await rt.connectorEndpoint('mail-send-answer', {
      requestId: request2.id,
      choice: 'send',
      rule: 'allow-recipient',
    }),
    true,
  )
  assert.equal(sendCalls, 2)
  // Restore writeFile before external adopt.
  fsp.writeFile = realWriteFile
  syncBuiltinESMExports()

  // Disk still has request2 as pending+sendingAt; simulate external edit + adoption now that
  // inFlightSendRequests no longer contains request2.id.
  const ext2 = readDiskState(home)
  assert.equal(ext2.mailRequests.m1.find(r => r.id === request2.id).status, 'pending')
  assert.equal(typeof ext2.mailRequests.m1.find(r => r.id === request2.id).sendingAt, 'number')
  ext2.prefs = { ...ext2.prefs, externalAfterExit: true }
  writeFileSync(join(home, 'state.json'), JSON.stringify(ext2))
  rmSync(join(home, 'state.lock'), { force: true })
  await rt.refresh()
  // Allow microtask save queued by reconcileStrandedMailSends() to flush.
  await rt.save()

  const live2 = rt.state.mailRequests.m1.find(r => r.id === request2.id)
  assert.equal(live2.status, 'sent', 'reconcileStrandedMailSends must settle already-sent request to sent via knownSendOutcomes')
  assert.equal(live2.sendingAt, undefined)
  assert.equal(live2.error, undefined)
  const disk2 = readDiskState(home)
  assert.equal(disk2.mailRequests.m1.find(r => r.id === request2.id).status, 'sent')
  assert.equal(disk2.mailRequests.m1.find(r => r.id === request2.id).sendingAt, undefined)
  assert.equal(disk2.prefs?.externalAfterExit, true)
})

test('R4 P2-2: mail_send pruning evicts terminal failed records even when they carry sendingAt', async (t) => {
  const { rt } = await setupMailRuntime(t, {
    connect: async () => ({
      kind: 'imap',
      usable: true,
      async close() {},
      async send() {},
    }),
  })

  // Seed 20 terminal 'failed' records that all carry sendingAt (post-dispatch failures / crash reconciliations).
  rt.state.mailRequests = { m1: [] }
  for (let i = 0; i < 20; i += 1) {
    rt.state.mailRequests.m1.push({
      id: `failed-with-sendingAt-${i}`,
      sessionId: 'm1',
      account: 'm1',
      to: `fail${i}@example.test`,
      cc: '',
      bcc: '',
      subject: `Failed #${i}`,
      body: 'Body',
      attachments: [],
      status: 'failed',
      askedAt: 1000 + i,
      sendingAt: 2000 + i,
      settledAt: 3000 + i,
      error: '550 connection dropped after DATA',
    })
  }

  // Creating a 21st card must evict the oldest terminal failed record (keeping list capped at 20).
  const card21 = await createPendingCard(rt, { subject: 'Card 21' })
  const list = rt.state.mailRequests.m1
  assert.equal(list.length, 20, 'terminal failed records carrying sendingAt must be pruned to MAX_REQUESTS')
  assert.equal(list.some(r => r.id === 'failed-with-sendingAt-0'), false, 'oldest terminal failed record should be evicted')
  assert.equal(list.some(r => r.id === card21.id), true)

  // Creating a 22nd card cancels card21 and evicts the next oldest terminal failed record.
  const card22 = await createPendingCard(rt, { subject: 'Card 22' })
  assert.equal(list.length, 20)
  assert.equal(list.some(r => r.id === 'failed-with-sendingAt-1'), false)
  assert.equal(list.some(r => r.id === card22.id), true)
})

test('R5 P1: a waiting approval card with allow-recipient or no-draft cannot restore rules revoked by another card require-approval', async (t) => {
  const cardAPaused = Promise.withResolvers()
  const releaseCardA = Promise.withResolvers()
  const cardCPaused = Promise.withResolvers()
  const releaseCardC = Promise.withResolvers()
  const { rt, home } = await setupMailRuntime(t, {
    connect: async () => ({
      kind: 'imap',
      usable: true,
      async close() {},
      async send(msg) {
        if (msg.subject === 'Card A Allow') {
          cardAPaused.resolve()
          await releaseCardA.promise
        } else if (msg.subject === 'Card C NoDraft') {
          cardCPaused.resolve()
          await releaseCardC.promise
        }
        return { messageId: `<${msg.subject}@mail.test>` }
      },
    }),
  })

  // Seed existing allow-recipient and noDraft rules.
  await rt.connectorEndpoint('mail-rule-set', { botId: 'm1', addRecipient: 'alice@example.test', noDraft: true })
  assert.deepEqual(rt.mailView().allowedRecipients, ['alice@example.test'])
  assert.deepEqual(rt.mailView().noDraftFor, ['m1'])

  // Seed two pending cards manually (both pending before either settles).
  const cardA = {
    id: 'card-a-allow',
    sessionId: 'm1',
    account: 'm1',
    to: 'alice@example.test',
    cc: '',
    bcc: '',
    subject: 'Card A Allow',
    body: 'Body A',
    attachments: [],
    status: 'pending',
    askedAt: Date.now(),
  }
  const cardB = {
    id: 'card-b-revoke',
    sessionId: 'm1',
    account: 'm1',
    to: 'alice@example.test',
    cc: '',
    bcc: '',
    subject: 'Card B Revoke',
    body: 'Body B',
    attachments: [],
    status: 'pending',
    askedAt: Date.now(),
  }
  const cardC = {
    id: 'card-c-nodraft',
    sessionId: 'm1',
    account: 'm1',
    to: 'bob@example.test',
    cc: '',
    bcc: '',
    subject: 'Card C NoDraft',
    body: 'Body C',
    attachments: [],
    status: 'pending',
    askedAt: Date.now(),
  }
  rt.state.mailRequests = { m1: [cardA, cardB, cardC] }
  await rt.save({ required: true })

  const pA = rt.connectorEndpoint('mail-send-answer', { requestId: cardA.id, choice: 'send', rule: 'allow-recipient' })
  const pC = rt.connectorEndpoint('mail-send-answer', { requestId: cardC.id, choice: 'send', rule: 'no-draft' })
  await Promise.all([cardAPaused.promise, cardCPaused.promise])

  // Card B settles with require-approval, revoking alice@example.test and m1 noDraft.
  assert.equal(await rt.connectorEndpoint('mail-send-answer', { requestId: cardB.id, choice: 'send', rule: 'require-approval' }), true)
  assert.deepEqual(rt.mailView().allowedRecipients, [])
  assert.deepEqual(rt.mailView().noDraftFor, [])

  // Release Card A and Card C: both settle to sent, neither restores revoked rules in memory or on disk.
  releaseCardA.resolve()
  releaseCardC.resolve()
  assert.equal(await pA, true)
  assert.equal(await pC, true)

  assert.deepEqual(rt.mailView().allowedRecipients, [], 'Card A must not restore revoked allowedRecipients')
  assert.deepEqual(rt.mailView().noDraftFor, [], 'Card C must not restore revoked noDraftFor')
  const disk = readDiskState(home)
  assert.deepEqual(disk.connectors?.mail?.allowedRecipients ?? [], [])
  assert.deepEqual(disk.connectors?.mail?.noDraftFor ?? [], [])
  assert.equal(disk.mailRequests.m1.find(r => r.id === cardA.id).status, 'sent')
  assert.equal(disk.mailRequests.m1.find(r => r.id === cardB.id).status, 'sent')
  assert.equal(disk.mailRequests.m1.find(r => r.id === cardC.id).status, 'sent')
})

test('R5 P2-1: failed reconcile save under stolen lock preserves knownSendOutcomes until reclaim persists sent', async (t) => {
  const { rt, home } = await setupMailRuntime(t, {
    connect: async () => ({
      kind: 'imap',
      usable: true,
      async close() {},
      async send() { return { messageId: '<reclaim-sent@mail.test>' } },
    }),
  })
  const request = await createPendingCard(rt, { to: 'reclaim@example.test', subject: 'Reclaim Preserves Sent' })

  // Fail Phase 4's settlement write so disk keeps pending+sendingAt while knownSendOutcomes remembers 'sent'.
  const realWriteFile = fsp.writeFile
  let writes = 0
  fsp.writeFile = async (file, ...rest) => {
    if (String(file).startsWith(join(home, 'state.json'))) {
      writes += 1
      if (writes === 2) throw Object.assign(new Error('EIO phase 4'), { code: 'EIO' })
    }
    return realWriteFile(file, ...rest)
  }
  syncBuiltinESMExports()
  t.after(() => {
    fsp.writeFile = realWriteFile
    syncBuiltinESMExports()
  })

  assert.equal(await rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'send' }), true)
  fsp.writeFile = realWriteFile
  syncBuiltinESMExports()

  // Simulate another live process stealing state.lock RIGHT AFTER onAdopted fires but BEFORE the queued
  // reconcile save runs: required save must reject so knownSendOutcomes is NOT deleted prematurely.
  const ext = readDiskState(home)
  assert.equal(ext.mailRequests.m1.find(r => r.id === request.id).status, 'pending')
  ext.prefs = { ...ext.prefs, stolenLockStep1: true }
  writeFileSync(join(home, 'state.json'), JSON.stringify(ext))
  let stolenOnce = false
  const offSteal = rt.onAdopted(() => {
    if (stolenOnce) return
    stolenOnce = true
    writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.pid, startedAt: Date.now() + 10_000, token: 'other-host' }))
  })
  t.after(() => offSteal())

  rmSync(join(home, 'state.lock'), { force: true })
  await rt.refresh()
  // Let microtask reconcile save run against the stolen lock and reject.
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(readDiskState(home).mailRequests.m1.find(r => r.id === request.id).status, 'pending')

  // Now the other host releases the lock and writes a new external revision; this host reclaims and adopts again.
  const ext2 = readDiskState(home)
  ext2.prefs = { ...ext2.prefs, stolenLockStep2: true }
  writeFileSync(join(home, 'state.json'), JSON.stringify(ext2))
  rmSync(join(home, 'state.lock'), { force: true })
  await rt.refresh()
  await rt.save({ required: true })

  const diskFinal = readDiskState(home)
  const reqFinal = diskFinal.mailRequests.m1.find(r => r.id === request.id)
  assert.equal(reqFinal.status, 'sent', 'reclaimed host must still remember sent outcome and persist sent, not failed')
  assert.equal(reqFinal.sendingAt, undefined)
  assert.equal(reqFinal.error, undefined)
})

test('R5 P2-2: stale lease failure on Card A does not close shared Gmail session or abort Card B live POST', async (t) => {
  const cardAMimePaused = Promise.withResolvers()
  const releaseCardAMime = Promise.withResolvers()
  const cardBFetchStarted = Promise.withResolvers()
  const releaseCardBFetch = Promise.withResolvers()
  const postedSubjects = []
  let cardBFetchAborted = false

  class SelectivePausedMailComposer {
    constructor(opts) {
      this.opts = opts
    }
    compile() {
      return {
        build: async () => {
          if (this.opts.subject === 'Card A Stale') {
            cardAMimePaused.resolve()
            return await releaseCardAMime.promise
          }
          return Buffer.from(`From: ${GMAIL_ADDRESS}\r\nTo: ${this.opts.to}\r\nSubject: ${this.opts.subject}\r\n\r\n${this.opts.text}`)
        },
      }
    }
  }

  const home = makeHome({
    connectors: { mail: { accounts: { g1: GMAIL_ACCOUNT } } },
  })
  const { rt } = await setupMailRuntime(t, {
    home,
    mailModules: { MailComposer: SelectivePausedMailComposer },
    mailFetch: async (url, init) => {
      if (String(url).includes('/messages/send')) {
        const payload = JSON.parse(String(init.body ?? '{}'))
        const decoded = Buffer.from(String(payload.raw ?? ''), 'base64url').toString('utf8')
        const subjectMatch = decoded.match(/Subject: ([^\r\n]+)/)
        const subject = subjectMatch?.[1] ?? 'unknown'
        postedSubjects.push(subject)
        if (subject === 'Card B Live') {
          cardBFetchStarted.resolve()
          await new Promise((resolve, reject) => {
            const onAbort = () => {
              cardBFetchAborted = true
              reject(init.signal?.reason ?? new Error('aborted'))
            }
            if (init.signal?.aborted) { onAbort(); return }
            init.signal?.addEventListener?.('abort', onAbort, { once: true })
            releaseCardBFetch.promise.then(() => {
              init.signal?.removeEventListener?.('abort', onAbort)
              resolve()
            })
          })
        }
        return new Response(JSON.stringify({ id: `gmail-${subject}` }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })
  await rt.secretEndpoint('secret-set', {
    name: mailSecretName(GMAIL_ADDRESS, 'TOKEN'),
    value: 'GMAIL-ACCESS-TOKEN',
    label: 'test',
  })

  const cardA = {
    id: 'shared-card-a',
    sessionId: 'm1',
    account: 'g1',
    to: 'a@example.test',
    cc: '',
    bcc: '',
    subject: 'Card A Stale',
    body: 'Body A',
    attachments: [],
    status: 'pending',
    askedAt: Date.now(),
  }
  const cardB = {
    id: 'shared-card-b',
    sessionId: 'm1',
    account: 'g1',
    to: 'b@example.test',
    cc: '',
    bcc: '',
    subject: 'Card B Live',
    body: 'Body B',
    attachments: [],
    status: 'pending',
    askedAt: Date.now(),
  }
  rt.state.mailRequests = { m1: [cardA, cardB] }
  await rt.save({ required: true })

  // Card A starts and pauses inside MIME build with lease #1.
  const pA = rt.connectorEndpoint('mail-send-answer', { requestId: cardA.id, choice: 'send' })
  await cardAMimePaused.promise

  // Rotate the lock (delete + reclaim via refresh) so the host now holds lease #2.
  rmSync(join(home, 'state.lock'), { force: true })
  await rt.refresh()

  // Card B starts with lease #2 on the SAME shared Gmail session and enters POST /messages/send.
  const pB = rt.connectorEndpoint('mail-send-answer', { requestId: cardB.id, choice: 'send' })
  await cardBFetchStarted.promise

  // Release Card A's MIME build: Card A fails assertBeforeDispatch with ELOCKLOST (stale lease #1).
  releaseCardAMime.resolve(Buffer.from(`From: ${GMAIL_ADDRESS}\r\nTo: a@example.test\r\nSubject: Card A Stale\r\n\r\nBody`))
  await assert.rejects(pA, err => err?.code === 'ELOCKLOST')

  // Card B's in-flight Gmail POST must NOT have been aborted by Card A's stale lease failure.
  assert.equal(cardBFetchAborted, false, 'Card A stale lease failure must not abort Card B on the shared Gmail session')
  releaseCardBFetch.resolve()
  assert.equal(await pB, true)
  assert.deepEqual(postedSubjects, ['Card B Live'])
  assert.equal(rt.state.mailRequests.m1.find(r => r.id === cardB.id).status, 'sent')
})
