import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { apply } from '../index.js'
import { INLINE_CHANNEL_ROUTES, PREFIX_CHANNEL_ROUTES } from '../src/host/channel.js'
import { createChannelRegistry } from '../src/host/channel-registry.js'
import { fakeContext } from './fake-ctx.js'

const PLUGIN_ROOT = resolve(import.meta.dirname, '..')
// Ratchet baseline for remaining inline `switch (endpoint)` cases in `src/host/channel.js`
// (#3140 Step 2: 212 original cases minus 3 `diagnostics` and 5 `telemetry` pilot routes).
// This number may only move down as domains migrate onto `registerChannelRoutes`.
const MAX_INLINE_CHANNEL_CASES = 204

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 } },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

function loadParsers() {
  const candidates = [
    process.env.DSH_HARNESS,
    join(PLUGIN_ROOT, 'dev', 'harness'),
    join(PLUGIN_ROOT, '..', 'deepseek-harness'),
  ]
  try {
    const common = execFileSync('git', ['-C', PLUGIN_ROOT, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim()
    candidates.push(join(dirname(common), 'deepseek-harness'))
  } catch {}
  const harness = candidates.find(dir => dir && existsSync(join(dir, 'node_modules', 'acorn', 'package.json')))
  if (!harness) throw new Error('Could not locate acorn in DSH_HARNESS or dev/harness; run `npm run harness` first')
  const req = createRequire(join(harness, 'package.json'))
  return { acorn: req('acorn'), walk: req('acorn-walk') }
}

const { acorn, walk } = loadParsers()

function parseFile(relPath) {
  const source = readFileSync(join(PLUGIN_ROOT, relPath), 'utf8')
  return acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module' })
}

function findFunctionBody(ast, name) {
  let found = null
  walk.simple(ast, {
    FunctionDeclaration(node) {
      if (node.id?.name === name) found = node.body
    },
    VariableDeclarator(node) {
      if (node.id?.type === 'Identifier' && node.id.name === name
        && (node.init?.type === 'ArrowFunctionExpression' || node.init?.type === 'FunctionExpression')) {
        found = node.init.body
      }
    },
    AssignmentExpression(node) {
      if (node.left?.type === 'MemberExpression' && !node.left.computed
        && node.left.property?.type === 'Identifier' && node.left.property.name === name
        && (node.right?.type === 'ArrowFunctionExpression' || node.right?.type === 'FunctionExpression')) {
        found = node.right.body
      }
    },
  })
  assert.ok(found, `Expected to find function ${name} in AST`)
  return found
}

function switchStringCases(node, discriminantName, context = discriminantName) {
  const out = []
  walk.simple(node, {
    SwitchStatement(sw) {
      if (sw.discriminant?.type === 'Identifier' && sw.discriminant.name === discriminantName) {
        for (const branch of sw.cases) {
          if (branch.test === null) continue
          if (branch.test.type === 'Literal' && typeof branch.test.value === 'string') {
            out.push(branch.test.value)
          } else {
            assert.fail(
              `Non-literal switch case (${branch.test.type}) found in switch (${context}); every route case must be a plain string literal so it cannot bypass the route audit`,
            )
          }
        }
      }
    },
  })
  return out
}

function extractOrderedStartsWithPrefixes(node, identName) {
  const prefixes = []
  walk.simple(node, {
    CallExpression(call) {
      if (call.callee?.type === 'MemberExpression' && !call.callee.computed
        && call.callee.object?.type === 'Identifier' && call.callee.object.name === identName
        && call.callee.property?.type === 'Identifier' && call.callee.property.name === 'startsWith') {
        const arg = call.arguments[0]
        if (arg?.type === 'Literal' && typeof arg.value === 'string') {
          prefixes.push(arg.value)
        } else {
          assert.fail(
            `Non-literal ${identName}.startsWith(${arg?.type ?? 'missing'}) found in channel.js; prefix dispatchers must use plain string literals`,
          )
        }
      }
    },
  })
  return prefixes
}

function comparedStringNames(node, identName, operators = ['===']) {
  const out = new Set()
  walk.simple(node, {
    BinaryExpression(expr) {
      if (!operators.includes(expr.operator)) return
      if (expr.left?.type === 'Identifier' && expr.left.name === identName && expr.right?.type === 'Literal' && typeof expr.right.value === 'string') {
        out.add(expr.right.value)
      } else if (expr.right?.type === 'Identifier' && expr.right.name === identName && expr.left?.type === 'Literal' && typeof expr.left.value === 'string') {
        out.add(expr.left.value)
      }
    },
  })
  return [...out]
}

function connectorObjectEndpoints(ast) {
  const out = []
  walk.simple(ast, {
    VariableDeclarator(node) {
      if (node.id?.type !== 'Identifier' || node.id.name !== 'endpoints' || node.init?.type !== 'ObjectExpression') return
      for (const prop of node.init.properties) {
        if (prop.type !== 'Property') continue
        if (prop.key?.type === 'Literal' && typeof prop.key.value === 'string') out.push(prop.key.value)
        else if (!prop.computed && prop.key?.type === 'Identifier') out.push(prop.key.name)
      }
    },
  })
  return out
}

function openRuntime(home) {
  const ctx = fakeContext()
  ctx.workspaceRegistry = { get: () => undefined, list: () => [] }
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (route) => {
    if (route.path === '/api/bot') ctx.route = route
    return register(route)
  }
  const rt = apply(ctx, { home, github: false })
  const call = async (endpoint, payload) => (
    await (await ctx.route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))).json()
  )
  return { ctx, rt, call }
}

test('createChannelRegistry rejects duplicate registrations, inline/prefix collisions, and invalid entries atomically', () => {
  const registry = createChannelRegistry({
    inlineRoutes: ['state', 'send'],
    prefixRoutes: [{ domain: 'jobs', prefix: 'job-', names: ['list', 'read'] }],
  })

  assert.deepEqual(registry.register('alpha', {
    'alpha-read': { readOnly: true, handler: () => 'ok' },
    'alpha-write': { handler: () => 'written' },
  }), ['alpha-read', 'alpha-write'])

  assert.equal(registry.has('alpha-read'), true)
  assert.equal(registry.isReadOnlyAllowed('alpha-read'), true)
  assert.equal(registry.isReadOnlyAllowed('alpha-write'), false)
  assert.equal(registry.get('toString'), undefined)
  assert.equal(registry.has('constructor'), false)
  assert.equal(registry.isReadOnlyAllowed('__proto__'), false)

  // Duplicate across domains fails atomically without committing sibling routes.
  assert.throws(() => registry.register('beta', {
    'beta-ok': { handler: () => 1 },
    'alpha-read': { handler: () => 2 },
  }), /already registered by domain "alpha"/)
  assert.equal(registry.has('beta-ok'), false)

  // Duplicate within same domain fails.
  assert.throws(() => registry.register('alpha', {
    'alpha-write': { handler: () => 3 },
  }), /already registered by domain "alpha"/)

  // Collision with inline channel.js case fails.
  assert.throws(() => registry.register('gamma', {
    state: { handler: () => 4 },
  }), /conflicts with an inline channel\.js switch case/)

  // Collision with prefix domain fails.
  assert.throws(() => registry.register('delta', {
    'job-list': { handler: () => 5 },
  }), /conflicts with prefix domain "jobs"/)

  // Invalid domain, table, handler, readOnly type, and forbidden names fail cleanly.
  assert.throws(() => registry.register('', { x: { handler: () => {} } }), TypeError)
  assert.throws(() => registry.register('bad', null), TypeError)
  assert.throws(() => registry.register('bad', {}), TypeError)
  assert.throws(() => registry.register('bad', { 'bad-route': { handler: 'not-a-fn' } }), TypeError)
  assert.throws(() => registry.register('bad', { 'bad-route': { handler: () => {}, readOnly: 'yes' } }), TypeError)
  assert.throws(() => registry.register('bad', { 'bad route': { handler: () => {} } }), TypeError)
  assert.throws(() => registry.register('bad', { constructor: { handler: () => {} } }), TypeError)

  // Inline / prefix overlap at construction time also throws.
  assert.throws(() => createChannelRegistry({
    inlineRoutes: ['job-list'],
    prefixRoutes: [{ domain: 'jobs', prefix: 'job-', names: ['list'] }],
  }), /conflicts with an inline channel\.js switch case/)
})

test('channel.js inline switch cases match INLINE_CHANNEL_ROUTES and never exceed the ratchet baseline', () => {
  const channelAst = parseFile('src/host/channel.js')
  const handleBody = findFunctionBody(channelAst, 'handle')
  const astCases = switchStringCases(handleBody, 'endpoint')

  assert.equal(astCases.length, new Set(astCases).size, 'Duplicate switch case in channel.js')
  assert.ok(
    astCases.length <= MAX_INLINE_CHANNEL_CASES,
    `channel.js inline switch cases grew to ${astCases.length} (max allowed: ${MAX_INLINE_CHANNEL_CASES}). Register new endpoints via registerChannelRoutes(domain, routes) instead of adding inline cases.`,
  )

  const sortedAst = [...astCases].sort((a, b) => a.localeCompare(b))
  const sortedDeclared = [...INLINE_CHANNEL_ROUTES].sort((a, b) => a.localeCompare(b))
  assert.deepEqual(
    sortedAst,
    sortedDeclared,
    'INLINE_CHANNEL_ROUTES in src/host/channel.js drifted from the actual switch (endpoint) cases',
  )

  // Every `endpoint.startsWith('<prefix>')` fallback branch in handle() must be declared
  // in PREFIX_CHANNEL_ROUTES, and any longer overlapping prefix (e.g. `engine-feedback-`
  // vs `engine-`) must appear before its shorter prefix in source dispatch order.
  const astPrefixOrder = extractOrderedStartsWithPrefixes(handleBody, 'endpoint')
  const astPrefixes = new Set(astPrefixOrder)
  const declaredPrefixes = new Set(PREFIX_CHANNEL_ROUTES.map(entry => entry.prefix))
  assert.deepEqual(
    [...astPrefixes].sort((a, b) => a.localeCompare(b)),
    [...declaredPrefixes].sort((a, b) => a.localeCompare(b)),
    'PREFIX_CHANNEL_ROUTES drifted from endpoint.startsWith(...) branches in src/host/channel.js',
  )
  for (const longer of astPrefixes) {
    for (const shorter of astPrefixes) {
      if (longer !== shorter && longer.startsWith(shorter)) {
        assert.ok(
          astPrefixOrder.indexOf(longer) < astPrefixOrder.indexOf(shorter),
          `Overlapping prefix "${longer}" must be dispatched before "${shorter}" in channel.js`,
        )
      }
    }
  }
})

test('AST route scanner fails closed on non-literal switch cases and dynamic startsWith prefixes', () => {
  const templateCaseAst = acorn.parse('function handle(endpoint) { switch (endpoint) { case `sneaky`: return 1; default: return 0 } }', {
    ecmaVersion: 'latest',
    sourceType: 'module',
  })
  assert.throws(
    () => switchStringCases(findFunctionBody(templateCaseAst, 'handle'), 'endpoint'),
    /Non-literal switch case \(TemplateLiteral\)/,
  )

  const dynamicPrefixAst = acorn.parse('function handle(endpoint, p) { if (endpoint.startsWith(p)) return 1 }', {
    ecmaVersion: 'latest',
    sourceType: 'module',
  })
  assert.throws(
    () => extractOrderedStartsWithPrefixes(findFunctionBody(dynamicPrefixAst, 'handle'), 'endpoint'),
    /Non-literal endpoint\.startsWith/,
  )
})

test('overlapping prefix routes dispatch to the more specific handler at runtime', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-registry-prefix-order-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const { ctx, rt, call } = openRuntime(home)
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  const hits = []
  rt.feedbackEndpoint = async (name) => {
    hits.push(['engine-feedback', name])
    return { handler: 'feedback', name }
  }
  rt.engineEndpoint = async (name) => {
    hits.push(['engine', name])
    return { handler: 'engine', name }
  }

  const fbRes = await call('engine-feedback-list', {})
  assert.deepEqual(fbRes, { ok: true, value: { handler: 'feedback', name: 'list' } })

  const engRes = await call('engine-diagnostics', {})
  assert.deepEqual(engRes, { ok: true, value: { handler: 'engine', name: 'diagnostics' } })

  assert.deepEqual(hits, [
    ['engine-feedback', 'list'],
    ['engine', 'diagnostics'],
  ])
})

test('PREFIX_CHANNEL_ROUTES and live runtime route enumeration match every prefix dispatcher AST 1-for-1', async (t) => {
  const byDomain = new Map(PREFIX_CHANNEL_ROUTES.map(entry => [entry.domain, entry]))

  const expectedByDomain = {
    computer: switchStringCases(findFunctionBody(parseFile('src/host/computer/index.js'), 'computerEndpoint'), 'endpoint'),
    workspace: comparedStringNames(findFunctionBody(parseFile('src/host/workspace-panel.js'), 'workspaceEndpoint'), 'name', ['===']),
    terminal: comparedStringNames(findFunctionBody(parseFile('src/host/workspace-panel.js'), 'terminalEndpoint'), 'name', ['===']),
    engine: switchStringCases(findFunctionBody(parseFile('src/host/engine-settings.js'), 'engineEndpoint'), 'name'),
    'engine-feedback': switchStringCases(findFunctionBody(parseFile('src/host/message-feedback.js'), 'feedbackEndpoint'), 'name'),
    plugins: switchStringCases(findFunctionBody(parseFile('src/host/plugins/index.js'), 'pluginEndpoint'), 'action'),
    'session-follow': comparedStringNames(findFunctionBody(parseFile('src/host/session-follow.js'), 'sessionEndpoint'), 'name', ['!==']),
    'session-controls': switchStringCases(findFunctionBody(parseFile('src/host/session-controls.js'), 'sessionControlsEndpoint'), 'name'),
    jobs: comparedStringNames(findFunctionBody(parseFile('src/host/jobs.js'), 'jobEndpoint'), 'name', ['===']),
  }

  assert.deepEqual(
    [...byDomain.keys()].sort((a, b) => a.localeCompare(b)),
    Object.keys(expectedByDomain).sort((a, b) => a.localeCompare(b)),
  )

  for (const [domain, astNames] of Object.entries(expectedByDomain)) {
    const declared = [...byDomain.get(domain).names].sort((a, b) => a.localeCompare(b))
    const actual = [...new Set(astNames)].sort((a, b) => a.localeCompare(b))
    assert.deepEqual(actual, declared, `PREFIX_CHANNEL_ROUTES drifted for domain "${domain}"`)
  }

  // Every connector endpoint in connectors/index.js must be reachable in the live route inventory.
  const home = mkdtempSync(join(tmpdir(), 'dsb-registry-ast-'))
  const { ctx, rt } = openRuntime(home)
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  const liveRoutes = rt.channelRoutes()
  const liveNames = liveRoutes.map(entry => entry.endpoint)
  assert.equal(liveNames.length, new Set(liveNames).size, 'Live channelRoutes() must never contain duplicate endpoints')

  const liveSet = new Set(liveNames)
  for (const connectorRoute of connectorObjectEndpoints(parseFile('src/host/connectors/index.js'))) {
    assert.equal(liveSet.has(connectorRoute), true, `Connector endpoint "${connectorRoute}" missing from live channelRoutes()`)
  }
})

test('pilot diagnostics and telemetry routes dispatch through the registry with full read-only and remote parity', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-registry-pilot-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const { ctx, rt, call } = openRuntime(home)
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  const routes = rt.channelRoutes()
  const byName = new Map(routes.map(entry => [entry.endpoint, entry]))

  for (const ep of ['diagnostics', 'diagnostics-log', 'diagnostics-clear']) {
    assert.deepEqual(byName.get(ep), { endpoint: ep, domain: 'diagnostics', kind: 'registered', readOnly: true })
  }
  assert.deepEqual(byName.get('telemetry-status'), { endpoint: 'telemetry-status', domain: 'telemetry', kind: 'registered', readOnly: true })
  assert.deepEqual(byName.get('telemetry-client-error'), { endpoint: 'telemetry-client-error', domain: 'telemetry', kind: 'registered', readOnly: true })
  for (const ep of ['telemetry-update', 'telemetry-reset-id', 'telemetry-clear-log']) {
    assert.deepEqual(byName.get(ep), { endpoint: ep, domain: 'telemetry', kind: 'registered', readOnly: false })
  }

  // Writable local window: diagnostics + telemetry all succeed.
  const diagReport = await call('diagnostics', {})
  assert.equal(diagReport.ok, true)
  assert.equal(typeof diagReport.value.markdown, 'string')
  const diagLog = await call('diagnostics-log', {})
  assert.equal(diagLog.ok, true)
  assert.equal(typeof diagLog.value, 'string')
  const diagClear = await call('diagnostics-clear', {})
  assert.deepEqual(diagClear, { ok: true, value: true })

  const telBefore = await call('telemetry-status', {})
  assert.equal(telBefore.ok, true)
  assert.equal(typeof telBefore.value.anonId, 'string')

  const telUpdated = await call('telemetry-update', { noticeAccepted: true, usage: false, errors: false })
  assert.equal(telUpdated.ok, true)
  assert.equal(telUpdated.value.noticeAccepted, true)

  const telReset = await call('telemetry-reset-id', {})
  assert.equal(telReset.ok, true)
  assert.notEqual(telReset.value.anonId, telBefore.value.anonId)

  const telCleared = await call('telemetry-clear-log', {})
  assert.equal(telCleared.ok, true)
  assert.deepEqual(telCleared.value.recentSent, [])

  const telErr = await call('telemetry-client-error', { errorName: 'Error', where: 'channel' })
  assert.deepEqual(telErr, { ok: true, value: true })

  // Remote direct calls: diagnostics allowed; telemetry refused with exact legacy messages.
  assert.equal((await rt.channelCall('diagnostics', {}, undefined, true)).ok, true)
  assert.equal((await rt.channelCall('diagnostics-log', {}, undefined, true)).ok, true)
  assert.equal((await rt.channelCall('diagnostics-clear', {}, undefined, true)).ok, true)

  assert.deepEqual(await rt.channelCall('telemetry-status', {}, undefined, true), {
    ok: false,
    error: { code: 'bot/refused', message: 'Privacy settings can only be viewed on this computer', details: {} },
  })
  for (const ep of ['telemetry-update', 'telemetry-reset-id', 'telemetry-clear-log', 'telemetry-client-error']) {
    assert.deepEqual(await rt.channelCall(ep, {}, undefined, true), {
      ok: false,
      error: { code: 'bot/refused', message: 'Privacy settings can only be changed on this computer', details: {} },
    }, ep)
  }

  // Read-only window: readOnly:true routes pass; readOnly:false routes return bot/read-only.
  rt.readOnly = () => 'The team is open elsewhere'
  assert.equal((await call('diagnostics', {})).ok, true)
  assert.equal((await call('diagnostics-log', {})).ok, true)
  assert.equal((await call('diagnostics-clear', {})).ok, true)
  assert.equal((await call('telemetry-status', {})).ok, true)
  assert.equal((await call('telemetry-client-error', { errorName: 'Error' })).ok, true)
  for (const ep of ['telemetry-update', 'telemetry-reset-id', 'telemetry-clear-log']) {
    const res = await call(ep, {})
    assert.deepEqual(res, {
      ok: false,
      error: { code: 'bot/read-only', message: 'The team is open elsewhere', details: {} },
    }, ep)
  }
})

test('local-agent account routes register outside the inline switch with accounts and login-status read-only', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-registry-la-accounts-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const { ctx, rt } = openRuntime(home)
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  const byName = new Map(rt.channelRoutes().map(entry => [entry.endpoint, entry]))
  assert.deepEqual(byName.get('local-agent-accounts'), {
    endpoint: 'local-agent-accounts', domain: 'local-agent-accounts', kind: 'registered', readOnly: true,
  })
  assert.deepEqual(byName.get('local-agent-login-status'), {
    endpoint: 'local-agent-login-status', domain: 'local-agent-accounts', kind: 'registered', readOnly: true,
  })
  for (const ep of ['local-agent-login-begin', 'local-agent-login-submit', 'local-agent-login-cancel', 'local-agent-logout']) {
    assert.deepEqual(byName.get(ep), {
      endpoint: ep, domain: 'local-agent-accounts', kind: 'registered', readOnly: false,
    }, ep)
  }

  rt.readOnly = () => 'The team is open elsewhere'
  const read = await rt.channelCall('local-agent-accounts', {})
  assert.equal(read.ok, true)
  const status = await rt.channelCall('local-agent-login-status', { route: 'local-codex-cli' })
  assert.equal(status.ok, true)
  const begin = await rt.channelCall('local-agent-login-begin', { route: 'local-codex-cli' })
  assert.deepEqual(begin, {
    ok: false,
    error: { code: 'bot/read-only', message: 'The team is open elsewhere', details: {} },
  })
})

test('runtime rt.registerChannelRoutes enforces collisions, read-only policy, and errorCode mapping', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-registry-rt-'))
  const { ctx, rt, call } = openRuntime(home)
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  // Collisions against migrated, inline, and prefix routes all throw synchronously.
  assert.throws(() => rt.registerChannelRoutes('dup', { diagnostics: { handler: () => true } }), /already registered/)
  assert.throws(() => rt.registerChannelRoutes('dup', { state: { handler: () => true } }), /inline channel\.js switch case/)
  assert.throws(() => rt.registerChannelRoutes('dup', { 'computer-stop': { handler: () => true } }), /prefix domain "computer"/)

  rt.registerChannelRoutes('sample-domain', {
    'sample-read': { readOnly: true, handler: ({ body }) => ({ echoed: body.v ?? null }) },
    'sample-write': { handler: ({ body }) => ({ saved: body.v ?? null }) },
    'sample-fail': { readOnly: true, handler: () => { throw Object.assign(new Error('bad input'), { code: 'bot/invalid' }) } },
    'sample-crash': { readOnly: true, handler: () => { throw new TypeError('boom') } },
  })

  assert.equal(rt.channelRoutes().some(r => r.endpoint === 'sample-read' && r.domain === 'sample-domain' && r.readOnly === true), true)
  assert.equal(rt.channelRoutes().some(r => r.endpoint === 'sample-write' && r.domain === 'sample-domain' && r.readOnly === false), true)

  assert.deepEqual(await call('sample-read', { v: 1 }), { ok: true, value: { echoed: 1 } })
  assert.deepEqual(await call('sample-write', { v: 2 }), { ok: true, value: { saved: 2 } })
  assert.deepEqual(await call('sample-fail', {}), { ok: false, error: { code: 'bot/invalid', message: 'bad input', details: {} } })
  assert.equal((await call('sample-crash', {})).error.code, 'bot/internal')

  rt.readOnly = () => 'Locked elsewhere'
  assert.deepEqual(await call('sample-read', { v: 3 }), { ok: true, value: { echoed: 3 } })
  assert.deepEqual(await call('sample-write', { v: 4 }), {
    ok: false,
    error: { code: 'bot/read-only', message: 'Locked elsewhere', details: {} },
  })
})
