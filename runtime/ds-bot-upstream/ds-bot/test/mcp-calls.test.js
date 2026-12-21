import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { createMcpCallLog, install, mcpCallsRoutes } from '../src/host/mcp-calls.js'
import { fakeContext } from './fake-ctx.js'

// A minimal runtime: the listeners ctx.on collects are fired by hand, like the other
// tools/execute tests in this suite.
function harness({ config = {}, selfOf } = {}) {
  const listeners = []
  const rt = {
    ctx: { on: (name, listener) => { if (name === 'tools/execute') listeners.push(listener) } },
    config,
    selfOf: selfOf ?? (sessionId => (sessionId === 's1' ? 'b1' : undefined)),
  }
  install(rt)
  const fire = async (exec, outcome) => {
    const calls = []
    for (const listener of listeners) {
      calls.push(await listener(exec, async () => {
        if (outcome instanceof Error) throw outcome
        return outcome
      }))
    }
    return calls
  }
  return { rt, listeners, fire, read: body => rt.mcpCalls.read(body) }
}

const exec = (name, args = {}, extra = {}) => ({ name, arguments: args, agent: { id: 's1' }, ...extra })
const ok = value => ({ isError: false, value, content: [{ type: 'text', text: 'ok' }] })
const mcpResult = content => ok({ content })

test('only MCP tool calls are logged, split into server and tool', async () => {
  const { fire, read } = harness()
  await fire(exec('mcp__playwright__browser_navigate', { url: 'https://example.com' }), mcpResult([{ type: 'text', text: 'done' }]))
  await fire(exec('read_file', { file_path: '/tmp/x' }), ok({ text: 'x' }))
  await fire(exec('mcp__bad server__tool'), ok({}))
  await fire(exec('mcp__onlyserver__'), ok({}))

  const { entries, recorded } = read()
  assert.equal(recorded, 1)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].server, 'playwright')
  assert.equal(entries[0].tool, 'browser_navigate')
  assert.equal(entries[0].status, 'ok')
  assert.equal(entries[0].sessionId, 's1')
  assert.equal(entries[0].botId, 'b1')
  assert.equal(entries[0].nested, undefined)
  assert.equal(typeof entries[0].startedAt, 'number')
  assert.equal(typeof entries[0].durationMs, 'number')
})

test('the server ends at the first __, so a tool name may contain __', async () => {
  const { fire, read } = harness()
  await fire(exec('mcp__github__sub__action'), ok({}))
  await fire(exec('mcp__my_server__do_it'), ok({}))
  await fire(exec('mcp__a__b__c__d'), ok({}))
  await fire(exec(`mcp__${'x'.repeat(40)}__tool`), ok({}))

  const { entries, recorded } = read()
  assert.equal(recorded, 3)
  assert.deepEqual(entries.map(entry => [entry.server, entry.tool]), [
    ['a', 'b__c__d'],
    ['my_server', 'do_it'],
    ['github', 'sub__action'],
  ])
})

test('an entry carries sizes and argument names, never values, content or error text', async () => {
  const { fire, read } = harness()
  const secret = 'should-not-reach-the-call-log'
  await fire(
    exec('mcp__github__create_issue', { title: secret, token: secret, 'bad key': 1 }),
    mcpResult([{ type: 'text', text: `created ${secret}` }, { type: 'image', data: 'A'.repeat(4000), mimeType: 'image/png' }]),
  )
  await fire(
    exec('mcp__github__list_issues'),
    { isError: true, error: { message: `failed with ${secret}`, info: { name: 'HttpError', code: 'HTTP_403' } }, content: [{ type: 'text', text: `Error: ${secret}` }] },
  )

  const { entries } = read()
  assert.equal(entries.length, 2)
  const serialized = JSON.stringify(entries)
  assert.equal(serialized.includes(secret), false)

  const failed = entries[0]
  assert.equal(failed.status, 'tool-error')
  assert.equal(failed.errorName, 'HttpError')
  assert.equal(failed.errorCode, 'HTTP_403')
  assert.equal(failed.resultBytes, Buffer.byteLength(JSON.stringify([{ type: 'text', text: `Error: ${secret}` }])))
  assert.equal(failed.blobItems, undefined)

  const created = entries[1]
  assert.equal(created.status, 'ok')
  assert.deepEqual(created.argKeys, ['title', 'token'])
  assert.equal(created.argBytes, Buffer.byteLength(JSON.stringify({ title: secret, token: secret, 'bad key': 1 })))
  assert.equal(created.resultBytes, Buffer.byteLength(JSON.stringify({ content: [{ type: 'text', text: `created ${secret}` }, { type: 'image', data: 'A'.repeat(4000), mimeType: 'image/png' }] })))
  assert.equal(created.blobItems, 1)
  assert.equal(created.blobBytes, 4000)
})

test('a call that throws is logged as failed and the failure still reaches the caller', async () => {
  const { fire, read } = harness()
  const boom = Object.assign(new Error('socket hang up: sk-live-do-not-log'), { name: 'SocketError', code: 'ECONNRESET' })
  await assert.rejects(() => fire(exec('mcp__mail__send', { to: 'a@b.c' }), boom), /socket hang up/)

  const [entry] = read().entries
  assert.equal(entry.status, 'failed')
  assert.equal(entry.errorName, 'SocketError')
  assert.equal(entry.errorCode, 'ECONNRESET')
  assert.equal(JSON.stringify(entry).includes('sk-live-do-not-log'), false)
})

test('a slow call that finishes after a fast one keeps the true time extremes and is reachable by id', async () => {
  let clock = 1_000
  const { rt, listeners } = harness({ config: { mcpCallNow: () => clock } })
  const [listener] = listeners
  let finishSlow
  const slowFinished = new Promise(resolve => { finishSlow = resolve })
  const slow = listener(exec('mcp__slow__crawl'), async () => { await slowFinished; return ok({}) })
  clock = 5_000
  const fast = listener(exec('mcp__fast__ping'), async () => ok({}))
  await fast
  assert.deepEqual(rt.mcpCalls.read().entries.map(entry => entry.server), ['fast'])

  finishSlow()
  await slow
  const all = rt.mcpCalls.read()
  assert.deepEqual(all.entries.map(entry => [entry.id, entry.server, entry.startedAt]), [[2, 'slow', 1_000], [1, 'fast', 5_000]])
  assert.equal(all.oldestAt, 1_000)
  assert.equal(all.newestAt, 5_000)
  // The start-time cursor has moved past the slow call; the id cursor has not.
  assert.deepEqual(rt.mcpCalls.read({ since: 5_000 }).entries.map(entry => entry.server), ['fast'])
  assert.deepEqual(rt.mcpCalls.read({ afterId: 1 }).entries.map(entry => entry.server), ['slow'])
})

test('unsafe error identities and oversized names are left out', async () => {
  const { fire, read } = harness()
  await fire(exec('mcp__x__y'), {
    isError: true,
    error: { message: 'nope', info: { name: 'Not An Identifier', code: 'has spaces and is quite long '.repeat(4) } },
    content: [],
  })
  await fire(exec('mcp__x__y'), {
    isError: true,
    error: { message: 'nope', info: { name: 'TimeoutError', code: 'ETIMEDOUT' } },
    content: [],
  })
  const [second, first] = read().entries
  assert.equal(first.errorName, undefined)
  assert.equal(first.errorCode, undefined)
  assert.equal(second.errorName, 'TimeoutError')
  assert.equal(second.errorCode, 'ETIMEDOUT')
})

test('a nested call and a long tool name are recorded as they are', async () => {
  const { fire, read } = harness()
  const long = 'z'.repeat(400)
  await fire(exec(`mcp__server__${long}`, {}, { parent: Symbol('token') }), mcpResult([]))
  const [entry] = read().entries
  assert.equal(entry.nested, true)
  assert.equal(entry.tool.length, 128)
  assert.equal(entry.argKeys.length, 0)
})

test('the log keeps the newest entries and answers newest first', () => {
  const log = createMcpCallLog({ capacity: 3 })
  for (let index = 1; index <= 5; index += 1) {
    log.record({ server: index % 2 === 0 ? 'even' : 'odd', tool: 't', startedAt: index * 1000, durationMs: 1, status: index === 4 ? 'tool-error' : 'ok', argKeys: [] })
  }
  const all = log.read()
  assert.equal(all.capacity, 3)
  assert.equal(all.recorded, 5)
  assert.equal(all.dropped, 2)
  assert.equal(all.matched, 3)
  assert.deepEqual(all.entries.map(entry => entry.id), [5, 4, 3])
  assert.equal(all.oldestAt, 3000)
  assert.equal(all.newestAt, 5000)

  assert.deepEqual(log.read({ limit: 1 }).entries.map(entry => entry.id), [5])
  assert.deepEqual(log.read({ since: 4000 }).entries.map(entry => entry.id), [5, 4])
  assert.deepEqual(log.read({ server: 'odd' }).entries.map(entry => entry.id), [5, 3])
  assert.deepEqual(log.read({ errorsOnly: true }).entries.map(entry => entry.id), [4])
  assert.equal(log.read({ since: 9000 }).matched, 0)
  assert.deepEqual(log.read({ limit: 99 }).entries.length, 3)
})

test('afterId keeps the entries recorded after that id, alone or with the other filters', () => {
  const log = createMcpCallLog({ capacity: 10 })
  for (let id = 1; id <= 5; id += 1) {
    log.record({ server: id % 2 === 0 ? 'even' : 'odd', tool: 't', startedAt: id * 1_000, durationMs: 1, status: id === 4 ? 'tool-error' : 'ok', argKeys: [] })
  }
  const ids = options => log.read(options).entries.map(entry => entry.id)
  assert.deepEqual(ids({ afterId: 3 }), [5, 4])
  assert.deepEqual(ids({ afterId: 5 }), [])
  assert.deepEqual(ids({ afterId: 0 }), [5, 4, 3, 2, 1])
  assert.deepEqual(ids({ afterId: 'x' }), [5, 4, 3, 2, 1])
  assert.deepEqual(ids({ afterId: 1.5 }), [5, 4, 3, 2, 1])
  assert.deepEqual(ids({ afterId: 3, server: 'odd' }), [5])
  assert.deepEqual(ids({ afterId: 3, errorsOnly: true }), [4])
  assert.deepEqual(ids({ afterId: 3, since: 4_000 }), [5, 4])
  assert.equal(log.read({ afterId: 3 }).matched, 2)
  assert.equal(log.read({ afterId: 3 }).recorded, 5)
})

test('the time extremes are the true ones however the calls finished', () => {
  const log = createMcpCallLog()
  assert.equal(log.read().oldestAt, null)
  assert.equal(log.read().newestAt, null)
  log.record({ server: 's', tool: 'late', startedAt: 9_000, durationMs: 1, status: 'ok', argKeys: [] })
  log.record({ server: 's', tool: 'early', startedAt: 1_000, durationMs: 1, status: 'ok', argKeys: [] })
  const { oldestAt, newestAt } = log.read()
  assert.equal(oldestAt, 1_000)
  assert.equal(newestAt, 9_000)
})

test('an unusable capacity falls back to the default', () => {
  for (const capacity of [0, -1, 1.5, 'many', undefined]) {
    const log = createMcpCallLog({ capacity })
    log.record({ server: 's', tool: 't', startedAt: 1, durationMs: 0, status: 'ok', argKeys: [] })
    assert.equal(log.read().capacity, 2000)
  }
})

test('the running host logs MCP calls and serves them on mcp-calls', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-mcp-calls-'))
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  const route = rt.channelRoutes().find(entry => entry.endpoint === 'mcp-calls')
  assert.deepEqual(route, { endpoint: 'mcp-calls', domain: 'mcp-calls', kind: 'registered', readOnly: true })

  const listener = (ctx.listeners.get('tools/execute') ?? []).find(entry => entry.name === 'mcpCallLog')
  assert.ok(listener, 'the call log listens on tools/execute')
  const secret = 'should-not-reach-the-call-log'
  await listener(
    { name: 'mcp__playwright__browser_navigate', arguments: { url: `https://example.com/?token=${secret}` }, agent: { id: 's1' } },
    async () => ({ isError: false, value: { content: [{ type: 'text', text: `ok ${secret}` }] }, content: [{ type: 'text', text: 'ok' }] }),
  )

  const local = await rt.channelCall('mcp-calls', {})
  assert.equal(local.ok, true)
  assert.equal(local.value.recorded, 1)
  assert.deepEqual(local.value.entries.map(entry => [entry.server, entry.tool, entry.status]), [['playwright', 'browser_navigate', 'ok']])
  assert.equal(JSON.stringify(local.value).includes(secret), false)

  const remote = await rt.channelCall('mcp-calls', {}, undefined, true)
  assert.equal(remote.ok, false)
  assert.equal(remote.error.code, 'bot/refused')
})

test('the route is read-only, local, and answers an empty log when the host has none', async () => {
  const { rt } = harness()
  const route = mcpCallsRoutes(rt)['mcp-calls']
  assert.equal(route.readOnly, true)
  assert.deepEqual(route.handler({ body: {} }), rt.mcpCalls.read({}))

  assert.throws(() => route.handler({ body: {}, remote: true }), { code: 'bot/refused' })

  const without = mcpCallsRoutes({})['mcp-calls']
  assert.deepEqual(without.handler({ body: undefined }), {
    capacity: 0, recorded: 0, dropped: 0, matched: 0, oldestAt: null, newestAt: null, entries: [],
  })
})
