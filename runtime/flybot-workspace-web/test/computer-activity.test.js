import {test} from 'node:test'
import assert from 'node:assert/strict'
import {COMPUTER_PATH, createComputers} from '../src/computer.js'

test('computer status exposes only the authorized Bot’s current desktop activity', async t => {
  const computers = createComputers('/unused', {available:() => true})
  t.after(() => computers.close())
  const workspace = 'a'.repeat(32)
  const agent = 'b'.repeat(32)
  const otherAgent = 'c'.repeat(32)
  const status = computers.handler((workspaceId, agentId) => {
    if (workspaceId !== workspace) return null
    if (agentId === agent) return {id:'chief'}
    if (agentId === otherAgent) return {id:'other'}
    return null
  })
  const get = (id = agent, from = workspace) => status(new Request(
    'https://flybot.example' + COMPUTER_PATH + '?' + new URLSearchParams({op:'status',workspace:from,agent:id}),
  ))
  const read = async id => (await get(id)).json()

  let turn = 1
  const first = Promise.withResolvers()
  const running = computers.trackActivity('chief', 'type', () => turn === 1, () => first.promise)
  const response = await get()
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  assert.deepEqual(await response.json(), {available:true,activity:{action:'type',state:'working'}})
  assert.deepEqual(await read(otherAgent), {available:true})
  assert.equal((await get(agent, 'd'.repeat(32))).status, 404)

  first.resolve('sensitive desktop text')
  assert.equal(await running, 'sensitive desktop text')
  assert.deepEqual(await read(), {available:true,activity:{action:'type',state:'done'}})

  const previous = Promise.withResolvers()
  const interrupted = computers.trackActivity('chief', 'click', () => turn === 1, () => previous.promise)
  turn = 2
  assert.deepEqual(await read(), {available:true})
  await computers.trackActivity('chief', 'inspect', () => turn === 2, async () => 'ready')
  previous.resolve('late click result')
  await interrupted
  assert.deepEqual(await read(), {available:true,activity:{action:'inspect',state:'done'}})

  const failure = new Error('sensitive desktop error')
  await assert.rejects(computers.trackActivity('chief', 'open', () => turn === 2, async () => { throw failure }), failure)
  assert.deepEqual(await read(), {available:true,activity:{action:'open',state:'failed'}})
  turn = undefined
  assert.deepEqual(await read(), {available:true})
})
