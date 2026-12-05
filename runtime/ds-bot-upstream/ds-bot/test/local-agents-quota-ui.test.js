import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

const text = node => typeof node === 'string' ? node : (node?.children ?? []).map(text).join('')
function findAll(nodes, match) {
  if (Array.isArray(nodes)) return nodes.flatMap(node => findAll(node, match))
  if (!nodes || typeof nodes !== 'object' || nodes.props.hidden) return []
  return [...(match(nodes) ? [nodes] : []), ...findAll(nodes.children, match)]
}

test('detected agent quota is on demand and renders all windows of each model', async () => {
  const code = await loadClientBundle("export { LocalAgentsPage } from './src/client/local-agents-page.js'")
  const harness = makeStatefulReact()
  const module = { exports: {} }
  const requests = []
  let answerQuota
  const route = 'antigravity'
  const ok = value => ({ ok: true, json: async () => ({ ok: true, value }) })
  runInNewContext(code, {
    module, exports: module.exports,
    require: name => name === 'react' ? harness.React : {},
    fetch: async (_url, init) => {
      const request = JSON.parse(init.body)
      requests.push(request)
      if (request.endpoint === 'local-agents' || request.endpoint === 'local-agent-refresh') {
        return ok({ detected: [
          { route, name: 'Antigravity', supportsQuota: true },
          { route: 'codex', name: 'Codex', supportsQuota: false },
        ], custom: [] })
      }
      return new Promise(resolve => { answerQuota = result => resolve(ok(result)) })
    },
  })
  const draw = () => harness.render(harness.React.createElement(module.exports.LocalAgentsPage, { run: promise => promise }))
  const button = (tree, label) => findAll(tree, node => node.type === 'button' && text(node) === label)
  const hasText = (tree, label) => findAll(tree, node => text(node) === label).length > 0
  const settle = () => new Promise(resolve => setImmediate(resolve))
  const quotaCalls = () => requests.filter(request => request.endpoint === 'local-agent-quota').map(request => request.payload)

  draw()
  await settle()
  let tree = draw()
  assert.deepEqual(quotaCalls(), [])
  assert.equal(button(tree, 'View quota').length, 1)
  button(tree, 'Refresh')[0].props.onClick()
  await settle()
  tree = draw()
  assert.deepEqual(quotaCalls(), [])

  button(tree, 'View quota')[0].props.onClick()
  tree = draw()
  assert.equal(button(tree, 'Hide quota')[0].props['aria-expanded'], true)
  assert.equal(button(tree, 'Refresh quota')[0].props.disabled, true)
  assert.ok(hasText(tree, 'Checking quota…'))
  assert.deepEqual(quotaCalls(), [{ route }])
  const fetchedAt = Date.UTC(2026, 11, 1, 12)
  const resetAt = Date.UTC(2026, 11, 2, 12)
  answerQuota({ status: 'ok', fetchedAt, groups: [
    { label: 'Model A', description: 'Fast model', windows: [
      { window: 'weekly', remainingFraction: 0.75, resetAt, disabled: false },
      { window: '5h', remainingFraction: null, resetAt: null, disabled: false },
    ] },
    { label: 'Model B', description: null, windows: [
      { window: 'weekly', remainingFraction: 0, resetAt: null, disabled: true },
      { window: '5h', remainingFraction: 0, resetAt: null, disabled: false },
    ] },
  ] })
  await settle()
  tree = draw()
  const groups = findAll(tree, node => node.props.className === 'bt-la-quota-group')
  assert.equal(groups.length, 2)
  const windows = group => Array.from(findAll(group, node => node.type === 'li'), li => Array.from(li.children.slice(0, 2), text))
  assert.deepEqual(windows(groups[0]), [
    ['Weekly quota', '75% remaining'], ['5-hour quota', 'Remaining quota unknown'],
  ])
  assert.ok(hasText(groups[0], 'Model A'))
  assert.ok(hasText(groups[0], 'Fast model'))
  assert.deepEqual(windows(groups[1]), [
    ['Weekly quota', 'Quota disabled'], ['5-hour quota', 'Quota exhausted'],
  ])
  const timestamps = Array.from(findAll(tree, node => node.type === 'time'), node => [node.props.dateTime, text(node)])
  assert.equal(timestamps.length, 2)
  assert.equal(timestamps[0][0], new Date(fetchedAt).toISOString())
  assert.match(timestamps[0][1], /^Last checked: /)
  assert.equal(timestamps[1][0], new Date(resetAt).toISOString())
  assert.match(timestamps[1][1], /^Resets: /)
  assert.deepEqual(quotaCalls(), [{ route }])

  button(tree, 'Refresh quota')[0].props.onClick()
  assert.deepEqual(quotaCalls(), [{ route }, { route, refresh: true }])
  answerQuota({ status: 'error', fetchedAt: null, groups: [], error: 'timeout' })
  await settle()
  tree = draw()
  assert.ok(hasText(tree, 'Could not check quota.'))
  button(tree, 'Try again')[0].props.onClick()
  assert.deepEqual(quotaCalls(), [{ route }, { route, refresh: true }, { route, refresh: true }])
  answerQuota({ status: 'unsupported', fetchedAt: null, groups: [], unsupportedReason: 'unavailable' })
  await settle()
  tree = draw()
  assert.ok(hasText(tree, 'Quota is unavailable.'))
  button(tree, 'Refresh quota')[0].props.onClick()
  answerQuota({ status: 'unsupported', fetchedAt: null, groups: [], unsupportedReason: 'version' })
  await settle()
  tree = draw()
  assert.ok(hasText(tree, 'Quota is not supported.'))
  button(tree, 'Hide quota')[0].props.onClick()
  tree = draw()
  assert.equal(button(tree, 'View quota')[0].props['aria-expanded'], false)
  assert.equal(quotaCalls().length, 4)
})
