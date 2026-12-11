import assert from 'node:assert/strict'
import { test } from 'node:test'
import { callKeepalive } from '../src/client/api.js'

test('callKeepalive posts keepalive JSON envelope to api/bot and swallows failures', () => {
  const originalFetch = globalThis.fetch
  const calls = []
  try {
    globalThis.fetch = (url, init) => {
      calls.push({ url, init })
      return Promise.resolve({ ok: true })
    }
    callKeepalive('workspace-unwatch', { watchId: 'w-1' })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, 'api/bot')
    assert.equal(calls[0].init.method, 'POST')
    assert.equal(calls[0].init.credentials, 'same-origin')
    assert.equal(calls[0].init.keepalive, true)
    assert.deepEqual(JSON.parse(calls[0].init.body), {
      endpoint: 'workspace-unwatch',
      payload: { watchId: 'w-1' },
    })

    // Sync throw and async rejection are both silently ignored during unload.
    globalThis.fetch = () => { throw new TypeError('body too large') }
    assert.doesNotThrow(() => callKeepalive('workspace-unwatch'))
    globalThis.fetch = () => Promise.reject(new Error('network gone'))
    assert.doesNotThrow(() => callKeepalive('workspace-unwatch', null))
    globalThis.fetch = undefined
    assert.doesNotThrow(() => callKeepalive('workspace-unwatch'))
  } finally {
    globalThis.fetch = originalFetch
  }
})
