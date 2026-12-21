import assert from 'node:assert/strict'
import { test } from 'node:test'
import { call } from '../src/client/api.js'
import { DELIVERY_PHASE, classifyRpcFailure, deliveryPhaseOf, isAbortError, isTransportFailure } from '../src/client/rpc-error.js'
import { roomItems } from '../src/host/mobile.js'
import {
  beginFailedSendRetry,
  clearFailedSends,
  createSendRequestId,
  endFailedSendRetry,
  finishInFlightSend,
  heldFailedUrls,
  inFlightUrls,
  isFailedSendRetrying,
  isSendConfirmed,
  pendingFailedByChat,
  reconcileFailedSends,
  registerDraftConfirmReconciler,
  subscribeFailedSends,
  trackFailedUrls,
  trackInFlightSend,
  trackInFlightUrls,
} from '../src/client/team-core/drafts.js'
import { createFeedController } from '../src/client/team-core/feed.js'

function withGlobals(overrides, fn) {
  const saved = new Map()
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }
  const restore = () => {
    for (const [key, desc] of saved.entries()) {
      if (desc === undefined) delete globalThis[key]
      else Object.defineProperty(globalThis, key, desc)
    }
  }
  return Promise.resolve().then(fn).finally(restore)
}

test('call() classifies online fetch throw as NETWORK transport failure with delivered-unknown phase', async () => {
  await withGlobals({
    navigator: { onLine: true },
    fetch: async () => { throw new TypeError('Failed to fetch') },
  }, async () => {
    await assert.rejects(
      () => call('send', { sessionId: 'bot-1', text: 'hello' }),
      (error) => {
        assert.equal(error.code, 'NETWORK')
        assert.equal(error.transport, true)
        assert.equal(error.phase, DELIVERY_PHASE.DELIVERED_UNKNOWN)
        assert.match(error.message, /Could not reach DSH/)
        assert.deepEqual(classifyRpcFailure(error), {
          code: 'NETWORK',
          transport: true,
          phase: DELIVERY_PHASE.DELIVERED_UNKNOWN,
        })
        return true
      },
    )
  })
})

test('call() classifies offline fetch throw as NETWORK transport failure with not-delivered phase', async () => {
  await withGlobals({
    navigator: { onLine: false },
    fetch: async () => { throw new TypeError('Failed to fetch') },
  }, async () => {
    await assert.rejects(
      () => call('send', { sessionId: 'bot-1', text: 'hello' }),
      (error) => {
        assert.equal(error.code, 'NETWORK')
        assert.equal(error.transport, true)
        assert.equal(error.phase, DELIVERY_PHASE.NOT_DELIVERED)
        return true
      },
    )
  })
})

test('call() keeps delivered-unknown when browser goes offline after fetch() starts', async () => {
  const nav = { onLine: true }
  await withGlobals({
    navigator: nav,
    fetch: async () => {
      nav.onLine = false
      throw new TypeError('Failed to fetch')
    },
  }, async () => {
    await assert.rejects(
      () => call('send', { sessionId: 'bot-1', text: 'hello' }),
      (error) => {
        assert.equal(error.code, 'NETWORK')
        assert.equal(error.transport, true)
        assert.equal(error.phase, DELIVERY_PHASE.DELIVERED_UNKNOWN)
        return true
      },
    )
  })
})

test('call() classifies HTTP 500/502/503/504 as transport delivered-unknown and HTTP 400 as non-transport not-delivered', async () => {
  for (const status of [500, 502, 503, 504]) {
    await withGlobals({
      fetch: async () => ({ ok: false, status }),
    }, async () => {
      await assert.rejects(
        () => call('send', { sessionId: 'bot-1', text: 'hello' }),
        (error) => {
          assert.equal(error.code, `HTTP_${status}`)
          assert.equal(error.status, status)
          assert.equal(error.transport, true)
          assert.equal(error.phase, DELIVERY_PHASE.DELIVERED_UNKNOWN)
          assert.equal(isTransportFailure(error), true)
          return true
        },
      )
    })
  }
  await withGlobals({
    fetch: async () => ({ ok: false, status: 400 }),
  }, async () => {
    await assert.rejects(
      () => call('send', { sessionId: 'bot-1', text: 'hello' }),
      (error) => {
        assert.equal(error.code, 'HTTP_400')
        assert.equal(error.transport, false)
        assert.equal(error.phase, DELIVERY_PHASE.NOT_DELIVERED)
        return true
      },
    )
  })
})

test('call() classifies broken response.json() and incomplete HTTP 200 envelopes as transport delivered-unknown', async () => {
  await withGlobals({
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => { throw new SyntaxError('Unexpected end of JSON input') },
    }),
  }, async () => {
    await assert.rejects(
      () => call('send', { sessionId: 'bot-1', text: 'hello' }),
      (error) => {
        assert.equal(error.code, 'NETWORK')
        assert.equal(error.transport, true)
        assert.equal(error.phase, DELIVERY_PHASE.DELIVERED_UNKNOWN)
        assert.equal(error.message, 'Lost connection while waiting for a response.')
        return true
      },
    )
  })

  for (const incomplete of [{}, [], null, { ok: false }, { ok: false, error: {} }, { value: true }]) {
    await withGlobals({
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => incomplete,
      }),
    }, async () => {
      await assert.rejects(
        () => call('send', { sessionId: 'bot-1', text: 'hello' }),
        (error) => {
          assert.equal(error.code, 'NETWORK')
          assert.equal(error.transport, true)
          assert.equal(error.phase, DELIVERY_PHASE.DELIVERED_UNKNOWN)
          return true
        },
      )
    })
  }
})

test('call() preserves AbortError and classifies structured host errors by phase', async () => {
  const abortError = Object.assign(new Error('Aborted'), { name: 'AbortError' })
  await withGlobals({
    fetch: async () => { throw abortError },
  }, async () => {
    await assert.rejects(() => call('send', {}), err => err === abortError)
  })
  await withGlobals({
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => { throw abortError },
    }),
  }, async () => {
    await assert.rejects(() => call('send', {}), err => err === abortError)
  })
  assert.equal(isAbortError(abortError), true)
  assert.equal(isTransportFailure(abortError), false)
  assert.deepEqual(classifyRpcFailure(abortError), {
    code: null,
    transport: false,
    phase: DELIVERY_PHASE.NOT_DELIVERED,
    aborted: true,
  })

  await withGlobals({
    fetch: async () => ({
      ok: true,
      json: async () => ({ ok: false, error: { code: 'bot/unavailable', message: 'Not confirmed', details: { requestId: 'r1' } } }),
    }),
  }, async () => {
    await assert.rejects(() => call('send', {}), (error) => {
      assert.equal(error.code, 'bot/unavailable')
      assert.equal(error.phase, DELIVERY_PHASE.DELIVERED_UNKNOWN)
      assert.equal(isTransportFailure(error), false)
      assert.equal(error.details?.requestId, 'r1')
      return true
    })
  })

  await withGlobals({
    fetch: async () => ({
      ok: true,
      json: async () => ({ ok: false, error: { code: 'bot/internal', message: 'Unexpected host failure' } }),
    }),
  }, async () => {
    await assert.rejects(() => call('send', {}), (error) => {
      assert.equal(error.code, 'bot/internal')
      assert.equal(error.phase, DELIVERY_PHASE.DELIVERED_UNKNOWN)
      assert.equal(deliveryPhaseOf(error), DELIVERY_PHASE.DELIVERED_UNKNOWN)
      return true
    })
  })

  await withGlobals({
    fetch: async () => ({
      ok: true,
      json: async () => ({ ok: false, error: { code: 'bot/refused', message: 'Read only' } }),
    }),
  }, async () => {
    await assert.rejects(() => call('send', {}), (error) => {
      assert.equal(error.code, 'bot/refused')
      assert.equal(error.phase, DELIVERY_PHASE.NOT_DELIVERED)
      assert.equal(isTransportFailure(error), false)
      return true
    })
  })

  await withGlobals({
    fetch: async () => ({
      ok: true,
      json: async () => ({ ok: false, error: { code: 'gateway/internal', message: 'carrier fault' } }),
    }),
  }, async () => {
    await assert.rejects(() => call('send', {}), (error) => {
      assert.equal(error.code, 'gateway/internal')
      assert.equal(error.transport, true)
      assert.equal(error.phase, DELIVERY_PHASE.DELIVERED_UNKNOWN)
      assert.equal(deliveryPhaseOf(error), DELIVERY_PHASE.DELIVERED_UNKNOWN)
      return true
    })
  })
})

test('createSendRequestId returns a UUID v4 compatible with host COMPOSER_REQUEST_ID', () => {
  const id = createSendRequestId()
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
  assert.notEqual(createSendRequestId(), id)
})

test('reconcileFailedSends requires durable: true + exact requestId, never lets live/queue/legacy/other-requestId receipts clear A, and protects in-flight URLs', () => {
  clearFailedSends()
  const revoked = []
  const origUrl = globalThis.URL
  globalThis.URL = { revokeObjectURL: url => revoked.push(url) }
  const notified = []
  const off = subscribeFailedSends(key => notified.push(key))
  try {
    const unknownItem = { isImage: true, name: 'a.png', mediaType: 'image/png', size: 120, previewUrl: 'blob:unknown-img' }
    const notDeliveredItem = { isImage: false, name: 'doc.txt', mediaType: 'text/plain', size: 40, previewUrl: 'blob:not-delivered' }
    const inFlightItem = { isImage: true, name: 'retry.png', mediaType: 'image/png', size: 99, previewUrl: 'blob:retrying-img' }
    trackFailedUrls([unknownItem, notDeliveredItem, inFlightItem], true)
    trackInFlightUrls([inFlightItem], true)

    pendingFailedByChat.set('bot-1', [
      { id: 'f1', requestId: 'req-a', text: 'hello', items: [unknownItem], phase: DELIVERY_PHASE.DELIVERED_UNKNOWN, time: 10_000 },
      { id: 'f2', requestId: 'req-b', text: 'hello', items: [notDeliveredItem], phase: DELIVERY_PHASE.NOT_DELIVERED, time: 10_000 },
      { id: 'f3', requestId: 'req-c', text: 'retrying', items: [inFlightItem], phase: DELIVERY_PHASE.DELIVERED_UNKNOWN, time: 10_000 },
    ])

    // Live non-durable SSE receipt carrying matching requestId MUST NOT confirm or clear A.
    assert.equal(reconcileFailedSends('bot-1', [{ requestId: 'req-a', text: 'hello', images: 1, fileCount: 0, time: 10_500 }]), false)
    assert.equal(isSendConfirmed('bot-1', 'req-a'), false)
    assert.equal(pendingFailedByChat.get('bot-1').length, 3)

    // Timeless Queue Dock row (with or without requestId/durable) must never clear failed entry A.
    assert.equal(reconcileFailedSends('bot-1', [{ requestId: 'req-a', text: 'hello', images: 1, fileCount: 0, fromQueue: true, durable: true }]), false)
    assert.equal(pendingFailedByChat.get('bot-1').length, 3)

    // Identical text + same attachment with a DIFFERENT requestId (independent send B) must never clear A.
    assert.equal(reconcileFailedSends('bot-1', [{
      requestId: 'req-other',
      durable: true,
      text: 'hello',
      images: 1,
      fileCount: 0,
      imageList: [{ name: 'a.png', mediaType: 'image/png', bytes: 120 }],
      time: 10_500,
    }]), false)
    assert.equal(pendingFailedByChat.get('bot-1').length, 3)

    // Durable exact requestId match clears f1 (delivered-unknown) and revokes its URL, leaving f2 (not-delivered) untouched.
    assert.equal(reconcileFailedSends('bot-1', [{ requestId: 'req-a', durable: true, text: 'hello', images: 1, fileCount: 0, time: 10_600 }]), true)
    assert.deepEqual(pendingFailedByChat.get('bot-1').map(e => e.id), ['f2', 'f3'])
    assert.deepEqual(revoked, ['blob:unknown-img'])
    assert.equal(heldFailedUrls.has('blob:unknown-img'), false)
    assert.deepEqual(notified, ['bot-1'])

    // Live queue rows (fromQueue: true) read in-memory agent.inbox before disk flush and
    // must NEVER confirm delivery or clear failed sends, even when carrying a matching requestId.
    assert.equal(reconcileFailedSends('bot-1', [{ requestId: 'req-c', text: 'retrying', images: 1, fileCount: 0, fromQueue: true }]), false)
    assert.equal(isSendConfirmed('bot-1', 'req-c'), false)
    assert.deepEqual(pendingFailedByChat.get('bot-1').map(e => e.id), ['f2', 'f3'])

    // Only a durable (non-queue) receipt with matching requestId clears f3, while still protecting its live in-flight URL.
    assert.equal(reconcileFailedSends('bot-1', [{ requestId: 'req-c', durable: true, text: 'retrying', images: 1, fileCount: 0, time: 11_000 }]), true)
    assert.deepEqual(pendingFailedByChat.get('bot-1').map(e => e.id), ['f2'])
    assert.deepEqual(revoked, ['blob:unknown-img'])
    assert.equal(inFlightUrls.has('blob:retrying-img'), true)

    // Matching durable requestId of a `not-delivered` entry does not clear it.
    assert.equal(reconcileFailedSends('bot-1', [{ requestId: 'req-b', durable: true, text: 'hello', images: 0, fileCount: 1, time: 12_000 }]), false)
    assert.deepEqual(pendingFailedByChat.get('bot-1').map(e => e.id), ['f2'])
  } finally {
    off()
    clearFailedSends()
    globalThis.URL = origUrl
  }
})

test('R3 P1-2: legacy receipts without requestId never fuzzy-clear failed sends (another client identical text or 600+ replayed receipts)', () => {
  clearFailedSends()
  try {
    const imgA = { isImage: true, name: 'alpha.png', mediaType: 'image/png', size: 100 }
    pendingFailedByChat.set('bot-legacy', [
      { id: 'f-text', requestId: 'req-1', text: 'ping', items: [], phase: DELIVERY_PHASE.DELIVERED_UNKNOWN, time: 10_000 },
      { id: 'f-att', requestId: 'req-2', text: '', items: [imgA], phase: DELIVERY_PHASE.DELIVERED_UNKNOWN, time: 10_000 },
    ])

    // Another client posts identical text B without requestId on a legacy host: first appearance
    // MUST NOT clear failed A (even if marked durable and timestamp/text match exactly).
    assert.equal(reconcileFailedSends('bot-legacy', [{
      sessionId: 's1',
      seq: 1,
      durable: true,
      text: 'ping',
      images: 0,
      fileCount: 0,
      time: 10_050,
    }]), false)
    assert.deepEqual(pendingFailedByChat.get('bot-legacy').map(e => e.id), ['f-text', 'f-att'])

    // Attachment receipt matching file name/mime/bytes but missing requestId MUST NOT clear f-att.
    assert.equal(reconcileFailedSends('bot-legacy', [{
      sessionId: 's1',
      seq: 2,
      durable: true,
      text: '',
      images: 1,
      fileCount: 0,
      imageList: [{ name: 'alpha.png', mediaType: 'image/png', bytes: 100 }],
      time: 10_100,
    }]), false)
    assert.deepEqual(pendingFailedByChat.get('bot-legacy').map(e => e.id), ['f-text', 'f-att'])

    // Even after 600 distinct legacy receipts (past any LRU dedup window) and replaying B, A remains intact.
    for (let i = 0; i < 600; i += 1) {
      assert.equal(reconcileFailedSends('bot-legacy', [{
        sessionId: 's1',
        seq: 10 + i,
        durable: true,
        text: `other-${i}`,
        images: 0,
        fileCount: 0,
        time: 10_200 + i,
      }]), false)
    }
    assert.equal(reconcileFailedSends('bot-legacy', [{
      sessionId: 's1',
      seq: 1,
      durable: true,
      text: 'ping',
      images: 0,
      fileCount: 0,
      time: 10_050,
    }]), false)
    assert.deepEqual(pendingFailedByChat.get('bot-legacy').map(e => e.id), ['f-text', 'f-att'])
  } finally {
    clearFailedSends()
  }
})

test('in-flight confirmation and shared retry lock coordinate across durable-first arrivals and chat switches', () => {
  clearFailedSends()
  try {
    trackInFlightSend('bot-1', { requestId: 'req-early', text: 'fast sse', items: [], time: 20_000 })
    assert.equal(isSendConfirmed('bot-1', 'req-early'), false)

    // Live non-durable SSE event arrives before the unary RPC settles: MUST NOT confirm.
    reconcileFailedSends('bot-1', [{ requestId: 'req-early', text: 'fast sse', images: 0, fileCount: 0, time: 20_010 }])
    assert.equal(isSendConfirmed('bot-1', 'req-early'), false)

    // Explicit host durable confirmation (`send-confirmed` / durable receipt) arrives before RPC drops.
    reconcileFailedSends('bot-1', [{ requestId: 'req-early', durable: true }])
    assert.equal(isSendConfirmed('bot-1', 'req-early'), true)
    assert.deepEqual(finishInFlightSend('bot-1', 'req-early', { succeeded: false }), { confirmed: true })

    // Shared retry lock blocks concurrent retries by entry id or requestId until explicitly ended.
    const entry = { id: 'fail-1', requestId: 'req-retry' }
    assert.equal(beginFailedSendRetry('bot-1', entry), true)
    assert.equal(isFailedSendRetrying(entry), true)
    assert.equal(beginFailedSendRetry('bot-1', entry), false)
    assert.equal(beginFailedSendRetry('bot-1', { id: 'fail-other', requestId: 'req-retry' }), false)
    endFailedSendRetry('bot-1', entry)
    assert.equal(isFailedSendRetrying(entry), false)
    assert.equal(beginFailedSendRetry('bot-1', entry), true)
  } finally {
    clearFailedSends()
  }
})

test('call("send") requires {"ok":true,"value":true} and treats missing or non-true value as delivered-unknown transport failure', async () => {
  for (const body of [{ ok: true }, { ok: true, value: false }, { ok: true, value: null }]) {
    await withGlobals({
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => body,
      }),
    }, async () => {
      await assert.rejects(() => call('send', { sessionId: 'bot-1', text: 'hello' }), (error) => {
        assert.equal(error.code, 'NETWORK')
        assert.equal(error.transport, true)
        assert.equal(error.phase, DELIVERY_PHASE.DELIVERED_UNKNOWN)
        return true
      })
    })
  }

  await withGlobals({
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, value: true }),
    }),
  }, async () => {
    assert.equal(await call('send', { sessionId: 'bot-1', text: 'hello' }), true)
  })
})

test('P1-1: roomItems preserves source.rpcId and durable flag so only durable matching requestId clears failed A', () => {
  clearFailedSends()
  try {
    pendingFailedByChat.set('room-1', [
      { id: 'f-room-a', requestId: 'req-room-a', text: 'same room msg', items: [], phase: DELIVERY_PHASE.DELIVERED_UNKNOWN, time: 10_000 },
    ])

    const otherClientHistory = roomItems([
      {
        seq: 5,
        type: 'user/message',
        time: 10_200,
        durable: true,
        data: { source: { kind: 'user', rpcId: 'req-room-b' }, content: [{ type: 'text', text: 'same room msg' }] },
      },
      { seq: 6, type: 'tool/call', data: { name: 'group_relay', callId: 'c1' } },
      { seq: 7, type: 'tool/result', data: { message: { toolCallId: 'c1', content: [{ type: 'text', text: '§1§ {"from":1,"anchor":"a1"}' }] } } },
    ], () => [{ kind: 'user', text: 'same room msg', time: 10_300, requestId: 'req-room-c', durable: true }])

    assert.equal(otherClientHistory.items[0].requestId, 'req-room-b')
    assert.equal(otherClientHistory.items[0].durable, true)
    assert.equal(otherClientHistory.items[1].requestId, 'req-room-c')
    assert.equal(otherClientHistory.items[1].durable, true)

    assert.equal(reconcileFailedSends('room-1', otherClientHistory.items), false)
    assert.deepEqual(pendingFailedByChat.get('room-1').map(e => e.id), ['f-room-a'])

    // Unflushed (non-durable) own receipt must NOT clear A.
    const unflushedOwn = roomItems([
      {
        seq: 8,
        type: 'user/message',
        time: 10_400,
        data: { source: { kind: 'user', rpcId: 'req-room-a' }, content: [{ type: 'text', text: 'same room msg' }] },
      },
    ])
    assert.equal(unflushedOwn.items[0].requestId, 'req-room-a')
    assert.equal(unflushedOwn.items[0].durable, undefined)
    assert.equal(reconcileFailedSends('room-1', unflushedOwn.items), false)
    assert.deepEqual(pendingFailedByChat.get('room-1').map(e => e.id), ['f-room-a'])

    // Durable own receipt clears A cleanly.
    const ownReceipt = roomItems([
      {
        seq: 8,
        type: 'user/message',
        time: 10_400,
        durable: true,
        data: { source: { kind: 'user', rpcId: 'req-room-a' }, content: [{ type: 'text', text: 'same room msg' }] },
      },
    ])
    assert.equal(ownReceipt.items[0].requestId, 'req-room-a')
    assert.equal(ownReceipt.items[0].durable, true)
    assert.equal(reconcileFailedSends('room-1', ownReceipt.items), true)
    assert.equal(pendingFailedByChat.has('room-1'), false)
  } finally {
    clearFailedSends()
  }
})

test('P1-3: finishInFlightSend with unconfirm rejects premature confirmation when host explicitly reports bot/unavailable', () => {
  clearFailedSends()
  try {
    trackInFlightSend('bot-q', { requestId: 'req-q', text: 'queued', items: [], time: 30_000 })
    // Live queue projection and non-durable live SSE must not confirm req-q.
    reconcileFailedSends('bot-q', [{ requestId: 'req-q', text: 'queued', fromQueue: true }])
    reconcileFailedSends('bot-q', [{ requestId: 'req-q', text: 'queued' }])
    assert.equal(isSendConfirmed('bot-q', 'req-q'), false)
    assert.deepEqual(finishInFlightSend('bot-q', 'req-q', { succeeded: false, unconfirm: true }), { confirmed: false })
  } finally {
    clearFailedSends()
  }
})

test('PR #3959 P1-1: only durable send-confirmed with recovered: true clears matching not-delivered entries and signals draft reconcilers', () => {
  clearFailedSends()
  const reconcilerCalls = []
  const offReconciler = registerDraftConfirmReconciler((chatKey, confirmedIds, meta) => {
    reconcilerCalls.push({
      chatKey,
      confirmed: Array.from(confirmedIds),
      recovered: Array.from(meta?.recoveredIds ?? []),
    })
    return false
  })
  try {
    pendingFailedByChat.set('bot-r', [
      { id: 'f-nd-1', requestId: 'req-nd-1', text: 'pre-step failed 1', items: [], phase: DELIVERY_PHASE.NOT_DELIVERED, code: 'bot/error', time: 40_000 },
      { id: 'f-nd-2', requestId: 'req-nd-2', text: 'pre-step failed 2', items: [], phase: DELIVERY_PHASE.NOT_DELIVERED, code: 'bot/error', time: 40_100 },
    ])

    // Non-durable or queued receipts with recovered: true must NOT clear anything.
    assert.equal(reconcileFailedSends('bot-r', [{ requestId: 'req-nd-1', recovered: true }]), false)
    assert.equal(reconcileFailedSends('bot-r', [{ requestId: 'req-nd-1', durable: true, fromQueue: true, recovered: true }]), false)
    assert.deepEqual(pendingFailedByChat.get('bot-r').map(e => e.id), ['f-nd-1', 'f-nd-2'])

    // Normal durable receipt without recovered: true must preserve not-delivered entries and pass empty recoveredIds.
    assert.equal(reconcileFailedSends('bot-r', [{ requestId: 'req-nd-1', durable: true }]), false)
    assert.deepEqual(pendingFailedByChat.get('bot-r').map(e => e.id), ['f-nd-1', 'f-nd-2'])
    assert.deepEqual(reconcilerCalls.at(-1), { chatKey: 'bot-r', confirmed: ['req-nd-1'], recovered: [] })

    // Explicit recovered: true durable receipt clears exact matching not-delivered entry, leaving other entries intact.
    assert.equal(reconcileFailedSends('bot-r', [{ requestId: 'req-nd-1', durable: true, recovered: true }]), true)
    assert.deepEqual(pendingFailedByChat.get('bot-r').map(e => e.id), ['f-nd-2'])
    assert.deepEqual(reconcilerCalls.at(-1), { chatKey: 'bot-r', confirmed: ['req-nd-1'], recovered: ['req-nd-1'] })

    // Feed controller forwards recovered: true from live send-confirmed SSE event into reconcileFailedSends.
    const emitted = []
    const feedCtrl = createFeedController({
      store: {
        roster: { getSnapshot: () => ({ byId: { 'bot-r': { id: 'bot-r' } }, roomsById: {} }) },
        ui: { getSnapshot: () => ({}) },
      },
      sessionStore: {
        shown: { getSnapshot: () => 'bot-r' },
        connection: { getSnapshot: () => ({ status: 'connected' }), set() {} },
        chat: { emit: (event, data) => emitted.push([event, data]) },
        streamingReply: new Set(),
        lastFeedReplySeq: new Map(),
        lastGroupNoticeSeq: new Map(),
        editRow() {},
        setStatus() {},
        openTurnOf: () => 0,
        recordClosingReply() {},
        advanceFeedMessageCursor: () => false,
        maxCoveredSeqOf: () => -1,
        confirmUserMessage() {},
      },
      openFeed: () => () => {},
    })

    // Normal send-confirmed via feed must NOT clear f-nd-2.
    feedCtrl.onFeed('send-confirmed', { requestId: 'req-nd-2', sessionId: 's-r', chatId: 'bot-r' })
    assert.deepEqual(pendingFailedByChat.get('bot-r').map(e => e.id), ['f-nd-2'])

    // send-confirmed with recovered: true via feed clears f-nd-2 cleanly.
    feedCtrl.onFeed('send-confirmed', { requestId: 'req-nd-2', sessionId: 's-r', chatId: 'bot-r', recovered: true })
    assert.equal(pendingFailedByChat.has('bot-r'), false)
    assert.equal(emitted.at(-1)?.[0], 'send-confirmed')
    assert.equal(emitted.at(-1)?.[1]?.recovered, true)
  } finally {
    offReconciler()
    clearFailedSends()
  }
})
