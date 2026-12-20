import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { STORAGE } from '../src/client/storage.js'
import { forgetKeptFiles, keepDraft } from '../src/client/draft-keep.js'
import {
  hasUnsentReloadRisk,
  registerReloadConfirmHost,
  registerReloadGuard,
  requestWindowReload,
} from '../src/client/reload-action.js'

beforeEach(() => {
  forgetKeptFiles()
})

test('registerReloadGuard composes external checks with hasKeptDraftFiles and supports unregistration', () => {
  let externalRisk = false
  const off = registerReloadGuard(() => externalRisk)
  const offNoop = registerReloadGuard(null)
  try {
    assert.equal(hasUnsentReloadRisk(), false)

    externalRisk = true
    assert.equal(hasUnsentReloadRisk(), true)

    let reloaded = 0
    let confirmReq = null
    const offHost = registerReloadConfirmHost((req) => { confirmReq = req })
    try {
      assert.equal(requestWindowReload({ reload: () => { reloaded += 1 } }), 'confirming')
      assert.equal(reloaded, 0)
      assert.ok(confirmReq && typeof confirmReq.confirm === 'function')

      confirmReq.confirm()
      assert.equal(reloaded, 1)
    } finally {
      offHost()
    }

    // Without host or globalThis.confirm, blocks without reloading and reports warning.
    const prevConfirm = globalThis.confirm
    globalThis.confirm = undefined
    try {
      let blockedReason = null
      assert.equal(
        requestWindowReload({
          reload: () => { reloaded += 1 },
          onBlocked: (reason) => { blockedReason = reason },
        }),
        'blocked',
      )
      assert.equal(reloaded, 1)
      assert.match(String(blockedReason), /Unsent attachments will be removed/)
    } finally {
      if (prevConfirm === undefined) delete globalThis.confirm
      else globalThis.confirm = prevConfirm
    }

    // Unregistering clears the guard and allows direct reload again.
    off()
    offNoop()
    assert.equal(hasUnsentReloadRisk(), false)
    assert.equal(requestWindowReload({ reload: () => { reloaded += 1 } }), 'reloaded')
    assert.equal(reloaded, 2)
  } finally {
    off()
  }
})

test('hasUnsentReloadRisk fails closed when a registered guard throws', () => {
  const offThrow = registerReloadGuard(() => { throw new Error('boom') })
  const offClean = registerReloadGuard(() => false)
  try {
    // Unknown state from a throwing guard must require confirmation rather than silently reloading.
    assert.equal(hasUnsentReloadRisk(), true)

    let reloaded = 0
    let confirmReq = null
    const offHost = registerReloadConfirmHost((req) => { confirmReq = req })
    try {
      assert.equal(requestWindowReload({ reload: () => { reloaded += 1 } }), 'confirming')
      assert.equal(reloaded, 0)
      confirmReq.confirm()
      assert.equal(reloaded, 1)
    } finally {
      offHost()
    }

    // Removing the throwing guard restores direct reload while clean guards return false.
    offThrow()
    assert.equal(hasUnsentReloadRisk(), false)

    keepDraft({
      chatId: 'bot-1',
      part: 'p1',
      text: '',
      files: [{ kind: 'file', file: { name: 'a.txt' } }],
    }, { getItem: () => null, setItem() {}, removeItem() {} })
    assert.equal(hasUnsentReloadRisk(), true)
  } finally {
    offThrow()
    offClean()
  }
})

test('PR #3128 R53 P1-2: debounced draft that fails first write during requestWindowReload blocks reload and retries cleanly once storage recovers', () => {
  const prevLocalStorage = globalThis.localStorage
  const map = new Map()
  let failWrites = true
  globalThis.localStorage = {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => {
      if (failWrites) throw new Error('QuotaExceededError')
      map.set(k, String(v))
    },
    removeItem: k => { map.delete(k) },
  }
  let reloaded = 0
  let confirmReq = null
  const offHost = registerReloadConfirmHost((req) => { confirmReq = req })
  try {
    // Plugin debounced save (300ms): no write has been attempted yet.
    keepDraft({ chatId: 'bot-deb', part: 'p1', text: 'typed before debounce', files: [] }, undefined, { deferMs: 300 })

    // Reload requested before the 300ms timer fires while storage rejects the first write.
    const status = requestWindowReload({ reload: () => { reloaded += 1 } })
    assert.equal(status, 'confirming', 'first write failure during pre-reload flush must require confirmation')
    assert.equal(reloaded, 0)
    assert.equal(confirmReq?.risk?.unpersistedText, true)
    assert.match(String(confirmReq?.message), /could not be saved/)
    assert.equal(map.has(STORAGE.drafts), false)

    // User cancels reload, frees quota, and retries reload -> retained debounced draft persists!
    failWrites = false
    const secondStatus = requestWindowReload({ reload: () => { reloaded += 1 } })
    assert.equal(secondStatus, 'reloaded', 'once storage recovers, retained debounced draft must persist and allow reload')
    assert.equal(reloaded, 1)
    assert.equal(JSON.parse(map.get(STORAGE.drafts))['bot-deb'].text, 'typed before debounce')
  } finally {
    offHost()
    if (prevLocalStorage === undefined) delete globalThis.localStorage
    else globalThis.localStorage = prevLocalStorage
  }
})

test('requestWindowReload tells the caller when the confirmation is cancelled', () => {
  const off = registerReloadGuard(() => true)
  let confirmReq = null
  const offHost = registerReloadConfirmHost((req) => { confirmReq = req })
  try {
    let reloaded = 0
    let cancelled = 0
    assert.equal(requestWindowReload({ reload: () => { reloaded += 1 }, onCancel: () => { cancelled += 1 } }), 'confirming')
    confirmReq.cancel()
    assert.equal(cancelled, 1)
    assert.equal(reloaded, 0)
    assert.doesNotThrow(() => requestWindowReload({ reload: () => {} }) && confirmReq.cancel())
  } finally {
    offHost()
    off()
  }
})
