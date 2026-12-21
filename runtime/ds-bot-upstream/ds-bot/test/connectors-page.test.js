import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

// jsdom comes from the harness that test/harness-resolve.mjs found, like the dsh packages.
const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, '..', 'deepseek-harness'), 'package.json'))('jsdom')

// The mailbox catalog row, bundled once and rendered with a minimal React stand-in whose
// useState survives re-renders: hooks are numbered by expansion order, which is
// stable because the tree expands the same way every pass.
const { outputFiles } = await build({
  stdin: {
    contents: "export { AddMenu, BotConnectors, ConnectorRow, MailCatalogRow, MailToolCell } from './src/client/connectors.js'\nexport { ConnectorsPage, CONNECTORS_PAGE_CSS } from './src/client/connectors-page.js'\nexport { SHELL_CSS } from './src/client/styles.js'",
    resolveDir: PLUGIN,
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const slotMap = new Map()
const slots = { set length(n) { if (n === 0) slotMap.clear() } }
let curPath = 'root'
let hookIdx = 0
let concrete = null
let props = {}
const expand = (node, path = 'root') => {
  if (node === null || node === undefined || node === false || node === true) return node
  if (Array.isArray(node)) return node.map((child, i) => expand(child, `${path}[${i}]`))
  if (typeof node !== 'object') return node
  if (typeof node.type === 'function') {
    const prevPath = curPath
    const prevIdx = hookIdx
    const nextPath = `${path}/${node.type.name || 'fn'}${node.props?.key !== undefined ? `:${node.props.key}` : ''}`
    curPath = nextPath
    hookIdx = 0
    try {
      const rendered = node.type(node.props)
      return expand(rendered, nextPath)
    } finally {
      curPath = prevPath
      hookIdx = prevIdx
    }
  }
  return { ...node, props: { ...(node.props ?? {}), children: expand(node.props?.children, `${path}/${String(node.type)}`) } }
}
let active = () => expand({ type: MailCatalogRow, props })
const rerender = () => { curPath = 'root'; hookIdx = 0; concrete = active() }
const react = {
  createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
  useContext: ctx => ctx.value,
  useCallback: fn => fn,
  useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  createElement: (type, p, ...children) => ({ type, props: { ...(p ?? {}), children } }),
  Fragment: 'fragment',
  useEffect() {}, useLayoutEffect() {},
  useState: (init) => {
    const k = `${curPath}#${hookIdx++}`
    if (!slotMap.has(k)) slotMap.set(k, typeof init === 'function' ? init() : init)
    return [slotMap.get(k), (value) => { slotMap.set(k, typeof value === 'function' ? value(slotMap.get(k)) : value); rerender() }]
  },
  useMemo: make => make(),
  useRef: (current) => {
    const k = `${curPath}#${hookIdx++}`
    if (!slotMap.has(k)) slotMap.set(k, { current })
    return slotMap.get(k)
  },
  useId: () => 'id',
}
const opened = []
const clipboard = { writeText: () => Promise.resolve() }
const dom = new JSDOM('<!doctype html><body></body>')
const module = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module, exports: module.exports,
  document: dom.window.document,
  navigator: { clipboard },
  window: { matchMedia: () => ({ matches: false }), dshDesktop: {}, open: (url) => { opened.push(url); return null } },
  require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: node => node } : {}),
})
const { AddMenu, BotConnectors, ConnectorRow, MailCatalogRow, MailToolCell, ConnectorsPage, CONNECTORS_PAGE_CSS, SHELL_CSS } = module.exports
// The mail tests below draw MailCatalogRow; the connector tests name their own component.
const render = (component = MailCatalogRow) => { active = () => expand({ type: component, props }); rerender() }
const renderCell = (cellProps) => { slots.length = 0; active = () => expand({ type: MailToolCell, props: cellProps }); rerender() }

const renderPage = (pageProps) => { active = () => expand({ type: ConnectorsPage, props: pageProps }); rerender() }

const flatten = (node, out = []) => {
  if (node === null || node === undefined || node === false || node === true) return out
  if (Array.isArray(node)) { node.forEach(n => flatten(n, out)); return out }
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
  flatten(node.props?.children, out)
  return out
}
const collect = (match, out = []) => {
  const walk = (node) => {
    if (node === null || node === undefined || node === false || node === true) return
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (typeof node !== 'object') return
    if (match(node)) out.push(node)
    walk(node.props?.children)
  }
  walk(concrete)
  return out
}
const click = (text) => {
  const button = collect(n => n.type === 'button' && flatten(n).join('') === text)[0]
  assert.ok(button, `button "${text}"`)
  button.props.onClick?.()
}
const fill = (label, value) => {
  const input = collect(n => n.type === 'input' && n.props?.['aria-label'] === label)[0]
  assert.ok(input, `input "${label}"`)
  input.props.onChange?.({ target: { value } })
}
const addressAt = domain => ['me', domain].join('@')
const flush = () => new Promise(resolve => setTimeout(resolve, 0))

test('the mail form shows the QQ guide with its links and closes after a good add', async () => {
  const adds = []
  const actions = {
    mailAccountAdd: (body) => { adds.push(body); return Promise.resolve({ accounts: [] }) },
    mailAccountRemove: () => Promise.resolve(true),
  }
  props = { mail: { accounts: [] }, actions }
  slots.length = 0
  render()
  click('Connect')
  click('QQ')
  const guide = collect(n => n.props?.className === 'bt-mail-guide')[0]
  assert.ok(guide, 'guide list')
  assert.equal(collect(n => n.type === 'li').length, 3)
  const links = collect(n => n.type === 'button' && n.props?.className === 'bt-connector-link')
  assert.equal(links.length, 2)
  opened.length = 0
  links.forEach(link => link.props.onClick())
  assert.equal(opened[0], 'https://mail.qq.com')
  assert.match(opened[1], /help\.mail\.qq\.com/)
  fill('Email address', addressAt('qq.com'))
  fill('Authorization code', 'CODE')
  click('Add')
  await flush()
  assert.equal(adds.length, 1)
  assert.equal(adds[0].provider, 'qq')
  assert.equal(collect(n => String(n.props?.className ?? '').includes('bt-mail-form')).length, 0, 'form closed after a resolved add')
})

test('a busy mail add blocks a second click and a good add clears the fields', async () => {
  const adds = []
  let release = null
  const actions = {
    mailAccountAdd: (body) => { adds.push(body); return new Promise(resolve => { release = resolve }) },
    mailAccountRemove: () => Promise.resolve(true),
  }
  props = { mail: { accounts: [] }, actions }
  slots.length = 0
  render()
  click('Connect')
  fill('Email address', addressAt('qq.com'))
  fill('Authorization code', 'CODE')
  click('Add')
  await flush()
  assert.equal(adds.length, 1)
  const adding = collect(n => n.type === 'button' && flatten(n).join('') === 'Verifying…')[0]
  assert.ok(adding, 'busy button reads Verifying…')
  assert.equal(adding.props.disabled, true)
  adding.props.onClick?.()
  await flush()
  assert.equal(adds.length, 1, 'a second click while busy adds nothing')
  const address = collect(n => n.type === 'input' && n.props?.['aria-label'] === 'Email address')[0]
  assert.equal(address.props.disabled, true, 'the fields are disabled while busy')
  release({ accounts: [] })
  await flush()
  assert.equal(collect(n => String(n.props?.className ?? '').includes('bt-mail-form')).length, 0, 'form closed after a resolved add')
  // The closed form unmounted; the stand-in keeps hook slots by index, so start them over.
  slots.length = 0
  render()
  click('Connect')
  assert.equal(collect(n => n.type === 'input' && n.props?.['aria-label'] === 'Email address')[0].props.value, '', 'address cleared')
  assert.equal(collect(n => n.type === 'input' && String(n.props?.className ?? '') === 'bt-secret-input')[0].props.value, '', 'code cleared')
  const qq = collect(n => n.type === 'button' && flatten(n).join('') === 'QQ')[0]
  assert.equal(qq.props['aria-pressed'], true, 'provider back to the default')
  click('Other')
  assert.equal(collect(n => n.type === 'input' && n.props?.['aria-label'] === 'IMAP host')[0].props.value, '', 'IMAP host cleared')
  assert.equal(collect(n => n.type === 'input' && n.props?.['aria-label'] === 'SMTP host')[0].props.value, '', 'SMTP host cleared')
})

test('the mail send card is an editable show_view form card with the approval rule menu', async () => {
  const bot = { id: 'b1', name: 'Chief' }
  const sender = addressAt('qq.com')
  const body = 'Hi **all**\n<!-- hidden --> [link](https://x.test)\n\nBye'
  const roster = {
    byId: { s1: bot },
    connectors: { mail: { accounts: [{ id: sender, address: sender }] } },
    mailRequests: {
      b1: [{ id: 'r1', callId: 'c1', sessionId: 's1', status: 'pending', account: sender, to: 'team@corp.dev', subject: 'Weekly_1', body, attachmentDetails: [{ name: 'report.pdf', size: 2048 }] }],
    },
  }
  const answers = []
  const ruleSets = []
  let opened = false
  renderCell({
    sessionId: 's1', callId: 'c1', roster,
    actions: {
      mailSendAnswer: (...args) => { answers.push(args); return Promise.resolve() },
      mailRuleSet: (payload) => { ruleSets.push(payload); return Promise.resolve() },
      openConnectors: () => { opened = true },
    },
  })
  const card = collect(n => String(n.props?.className ?? '').split(' ').includes('bt-mail-card'))[0]
  assert.ok(card, 'mail card root')
  assert.ok(card.props.className.split(' ').includes('bt-q'), 'framed like every other request card')
  assert.equal(flatten(collect(n => n.props?.className === 'bt-q-title')[0]).join(''), 'Mail')
  assert.ok(collect(n => n.props?.className === 'bt-card-icon')[0], 'mail icon in header')
  // Prefilled fields: subject, readOnly from, editable to, editable cc, multiline body.
  const subjectInput = collect(n => n.type === 'input' && n.props?.['aria-label'] === 'Subject')[0]
  const fromInput = collect(n => n.type === 'input' && n.props?.['aria-label'] === 'From')[0]
  const toInput = collect(n => n.type === 'input' && n.props?.['aria-label'] === 'To')[0]
  const ccInput = collect(n => n.type === 'input' && n.props?.['aria-label'] === 'Cc')[0]
  const bodyArea = collect(n => n.type === 'textarea' && n.props?.['aria-label'] === 'Message')[0]
  assert.equal(subjectInput.props.value, 'Weekly_1')
  assert.equal(fromInput.props.value, sender)
  assert.equal(fromInput.props.readOnly, true)
  assert.equal(toInput.props.value, 'team@corp.dev')
  assert.equal(ccInput.props.value, '')
  assert.equal(bodyArea.props.value, body, 'body stays literal in textarea')
  const attachmentsNode = collect(n => n.props?.className === 'bt-mail-attachments')[0]
  assert.ok(attachmentsNode && flatten(attachmentsNode).join('').includes('report.pdf (2 KB)'), 'attachments')
  // Approval menu defaults to Needs approval.
  const ruleBtn = collect(n => n.type === 'button' && n.props?.className === 'bt-mail-rule-btn')[0]
  assert.equal(flatten(ruleBtn).join(''), 'Needs approval')
  ruleBtn.props.onClick()
  click('Allow recipient')
  await flush()
  assert.equal(ruleSets.length, 1)
  assert.equal(ruleSets[0].mode, 'allow-recipient')
  assert.equal(flatten(collect(n => n.type === 'button' && n.props?.className === 'bt-mail-rule-btn')[0]).join(''), 'Allow recipient')
  // Manage rules opens Connectors settings.
  collect(n => n.type === 'button' && n.props?.className === 'bt-mail-rule-btn')[0].props.onClick()
  click('Manage rules')
  assert.equal(opened, true)
  // Edit recipient and body in the card, then press Send.
  toInput.props.onChange({ target: { value: 'edited@corp.dev' } })
  collect(n => n.type === 'textarea' && n.props?.['aria-label'] === 'Message')[0].props.onChange({ target: { value: 'Edited body' } })
  const send = collect(n => n.type === 'button' && n.props?.className === 'bt-q-submit')[0]
  assert.equal(flatten(send).join(''), 'Send')
  assert.equal(flatten(collect(n => n.type === 'button' && n.props?.className === 'bt-q-btn')[0]).join(''), 'Discard')
  send.props.onClick()
  await flush()
  assert.equal(answers.length, 1)
  assert.equal(answers[0][0], 'r1')
  assert.equal(answers[0][1], 'send')
  assert.equal(answers[0][2].rule, 'allow-recipient')
  assert.equal(answers[0][2].fields.to, 'edited@corp.dev')
  assert.equal(answers[0][2].fields.body, 'Edited body')
})

test('a failed mail add shows the host message inside the form', async () => {
  const actions = {
    mailAccountAdd: () => Promise.reject(new Error('The password was refused. Use the mailbox app password or authorization code, not the account password.')),
    mailAccountRemove: () => Promise.resolve(true),
  }
  props = { mail: { accounts: [] }, actions }
  slots.length = 0
  render()
  click('Connect')
  fill('Email address', addressAt('qq.com'))
  fill('Authorization code', 'WRONG')
  click('Add')
  await flush()
  const alert = collect(n => n.props?.role === 'alert')[0]
  assert.ok(alert, 'inline error')
  assert.match(flatten(alert).join(''), /password was refused/)
  assert.ok(String(collect(n => String(n.props?.className ?? '').includes('bt-mail-form'))[0]?.props?.className ?? '').includes('bt-mail-form'), 'form stays open')
})

test('a Gmail add says it is checking and maps a host failure code to a next step', async () => {
  let reject = null
  const actions = {
    mailAccountAdd: () => new Promise((_, no) => { reject = no }),
    mailAccountRemove: () => Promise.resolve(true),
  }
  props = { mail: { accounts: [] }, actions }
  slots.length = 0
  render()
  click('Connect')
  fill('Email address', addressAt('gmail.com'))
  fill('App password', 'abcd efgh ijkl mnop')
  click('Add')
  await flush()
  const status = collect(n => n.props?.role === 'status' && /Checking Gmail/.test(flatten(n).join('')))[0]
  assert.ok(status, 'the click is acknowledged while the host verifies')
  reject(Object.assign(new Error('Gmail verification timed out. Check your network or proxy can reach Gmail and try again.'), { code: 'bot/mail-gmail-timeout' }))
  await flush()
  assert.equal(collect(n => n.props?.role === 'status' && /Checking Gmail/.test(flatten(n).join(''))).length, 0)
  assert.match(flatten(collect(n => n.props?.role === 'alert')[0]).join(''), /did not answer within 20 seconds.*network or proxy/)
})

test('copied Gmail diagnostics carry the failure code and no account details', async () => {
  const copied = []
  const writeText = clipboard.writeText
  clipboard.writeText = (text) => { copied.push(text); return Promise.resolve() }
  try {
    const actions = {
      mailAccountAdd: () => Promise.reject(Object.assign(new Error('Gmail refused the sign-in for someone'), { code: 'bot/mail-gmail-auth' })),
      mailAccountRemove: () => Promise.resolve(true),
    }
    props = { mail: { accounts: [] }, actions }
    slots.length = 0
    render()
    click('Connect')
    fill('Email address', addressAt('gmail.com'))
    fill('App password', 'secretapppassword')
    click('Add')
    await flush()
    assert.match(flatten(collect(n => n.props?.role === 'alert')[0]).join(''), /app password/)
    click('Copy diagnostics')
    await flush()
    assert.equal(copied.length, 1)
    assert.match(copied[0], /Code: bot\/mail-gmail-auth/)
    assert.match(copied[0], /Provider: gmail/)
    assert.doesNotMatch(copied[0], /gmail\.com|secretapppassword|someone/)
    assert.ok(collect(n => n.props?.className === 'bt-connector-copied-text').length > 0, 'the copy is confirmed')
  } finally {
    clipboard.writeText = writeText
  }
})

for (const [code, step] of [['bot/mail-gmail-signin', /sign in to Google in your browser/i], ['bot/mail-gmail-tls', /secure connection.*proxy settings/]]) {
  test(`a Gmail add failing with ${code} shows its own next step`, async () => {
    const actions = {
      mailAccountAdd: () => Promise.reject(Object.assign(new Error('host text'), { code })),
      mailAccountRemove: () => Promise.resolve(true),
    }
    props = { mail: { accounts: [] }, actions }
    slots.length = 0
    render()
    click('Connect')
    fill('Email address', addressAt('gmail.com'))
    fill('App password', 'pw')
    click('Add')
    await flush()
    const alert = flatten(collect(n => n.props?.role === 'alert')[0]).join('')
    assert.match(alert, step)
    assert.doesNotMatch(alert, /app password/)
    assert.equal(collect(n => n.type === 'button' && flatten(n).join('') === 'Copy diagnostics').length, 1)
  })
}

test('a mail failure without a Gmail code offers no diagnostics copy', async () => {
  const actions = {
    mailAccountAdd: () => Promise.reject(Object.assign(new Error('Could not verify Gmail.'), { code: 'bot/refused' })),
    mailAccountRemove: () => Promise.resolve(true),
  }
  props = { mail: { accounts: [] }, actions }
  slots.length = 0
  render()
  click('Connect')
  fill('Email address', addressAt('gmail.com'))
  fill('App password', 'pw')
  click('Add')
  await flush()
  assert.match(flatten(collect(n => n.props?.role === 'alert')[0]).join(''), /Could not verify Gmail\./)
  assert.equal(collect(n => n.type === 'button' && flatten(n).join('') === 'Copy diagnostics').length, 0)
})

// Your own MCP servers: an address may sign in with OAuth, a command cannot.
test('the add form offers OAuth only for an address and sends the flag', async () => {
  const adds = []
  const actions = { connectorAdd: (body) => { adds.push(body); return Promise.resolve({ connectors: [] }) } }
  // The real page passes a `run` that shows failures; here it just awaits.
  props = { actions, run: task => Promise.resolve(task) }
  slots.length = 0
  render(AddMenu)
  click('Add')
  // The switch keeps its own aria-label inside the row.
  const findToggle = () => collect(n => n.type === 'button' && n.props?.['aria-label'] === 'Sign in')[0]
  const findAdd = () => collect(n => n.type === 'button' && flatten(n).join('') === 'Add').at(-1)
  assert.ok(findToggle(), 'the address form offers OAuth sign-in')
  fill('Server address', 'https://mcp.example.com/mcp')
  findToggle().props.onClick()
  assert.equal(findToggle().props['aria-checked'], true)
  fill('Name', 'Example')
  findAdd().props.onClick()
  await flush()
  // Bodies cross the vm boundary, so compare field by field rather than by prototype.
  const pick = body => ({ ...body })
  assert.deepEqual(pick(adds[0]), { name: 'Example', url: 'https://mcp.example.com/mcp', oauth: true })

  // Off by default: a fixed-header server sends no flag and behaves as it always did.
  adds.length = 0
  slots.length = 0
  render(AddMenu)
  click('Add')
  fill('Server address', 'https://fixed.example.com/mcp')
  fill('Name', 'Fixed')
  findAdd().props.onClick()
  await flush()
  assert.deepEqual(pick(adds[0]), { name: 'Fixed', url: 'https://fixed.example.com/mcp' })

  // A command has no browser sign-in to offer, and switching back drops the flag.
  slots.length = 0
  render(AddMenu)
  click('Add')
  fill('Server address', 'https://mcp.example.com/mcp')
  click('Command')
  assert.equal(collect(n => n.props?.['aria-label'] === 'Sign in').length, 0, 'no OAuth switch for command')
  click('Address')
  assert.equal(findToggle().props['aria-checked'], false)

  // Turning it on and then switching kinds must not carry the choice back: an address
  // submitted after that would otherwise silently ask for OAuth.
  slots.length = 0
  render(AddMenu)
  click('Add')
  fill('Server address', 'https://mcp.example.com/mcp')
  findToggle().props.onClick()
  assert.equal(findToggle().props['aria-checked'], true)
  click('Command')
  click('Address')
  assert.equal(findToggle().props['aria-checked'], false, 'switching kinds clears the OAuth choice')
  adds.length = 0
  fill('Server address', 'https://after-switch.example.com/mcp')
  fill('Name', 'After switch')
  findAdd().props.onClick()
  await flush()
  assert.deepEqual(pick(adds[0]), { name: 'After switch', url: 'https://after-switch.example.com/mcp' })
})

// An added OAuth server that has not signed in yet keeps a way to be removed.
test('an unconnected added server still offers Remove', async () => {
  const removed = []
  const actions = { connectorDisconnect: (id) => { removed.push(id); return Promise.resolve({ connectors: [] }) } }
  const renderRow = (connector) => { props = { connector, actions }; slots.length = 0; render(ConnectorRow) }
  const base = { id: 'box', name: 'Simular Box', category: 'custom', about: 'https://mcp.box.simular.ai/mcp', auth: { kind: 'oauth' }, custom: true, offFor: [], tools: 0 }

  renderRow({ ...base, state: 'off' })
  const offRemove = collect(n => n.type === 'button' && flatten(n).join('') === 'Remove')[0]
  assert.ok(offRemove, 'an added server that never signed in can be removed')
  offRemove.props.onClick()
  await flush()
  assert.deepEqual(removed, ['box'])

  // A catalog connector with no sign-in still says Disconnect, not Remove.
  renderRow({ id: 'context7', name: 'Context7', category: 'docs', about: '', auth: { kind: 'none' }, offFor: [], tools: 0, state: 'off' })
  assert.equal(collect(n => n.type === 'button' && flatten(n).join('') === 'Remove').length, 0, 'catalog rows never say Remove')
})

// An added server has no catalog category, and an OAuth one stays off until its
// sign-in finishes: without a section of its own it is on neither the default page
// nor Connected, and Connect and Remove are reachable by search only.
test('an added OAuth server that has not signed in is listed on the default page', async () => {
  slots.length = 0
  const connects = []
  const added = { id: 'example-mcp', name: 'Example MCP', category: 'custom', about: 'https://mcp.example.com/mcp', auth: { kind: 'oauth' }, custom: true, offFor: [], tools: 0, state: 'off' }
  const actions = { connectorConnect: (id) => { connects.push(id); return Promise.resolve({ connectors: [added] }) } }
  renderPage(pageWith(added, actions))
  const connect = sectionButton('Other MCP server', 'Connect')
  assert.ok(connect, 'the added server offers Connect under its own heading')
  connect.props.onClick()
  await flush()
  assert.deepEqual(connects, ['example-mcp'])
})

// The rows the host sends (`pending` is the row built in connectors/index.js).
const githubAuth = { kind: 'oauth', client: { id: 'client' }, token: true }
const github = extra => ({ id: 'github', name: 'GitHub', category: 'dev', auth: githubAuth, state: 'off', ...extra })
const devicePending = userCode => ({ state: 'connecting', pending: { kind: 'device', userCode, verificationUri: 'https://github.com/login/device', expiresAt: 4102444800000 } })
const pageWith = (app, actions = {}) => ({ roster: { connectors: { connectors: [app], mail: { accounts: [] } } }, actions })
const has = className => collect(n => String(n.props?.className ?? '').split(' ').includes(className))
const pageText = () => flatten(concrete).join(' ')
const sectionOf = (node) => {
  for (const section of collect(n => n.type === 'section')) {
    const inside = []
    const walk = (n) => { if (Array.isArray(n)) n.forEach(walk); else if (n && typeof n === 'object') { inside.push(n); walk(n.props?.children) } }
    walk(section)
    if (inside.includes(node)) return flatten(collect(n => n === section)[0].props.children[0]).join('')
  }
  return null
}
const sectionButton = (section, text) => collect(n => n.type === 'button' && flatten(n).join('') === text).find(n => sectionOf(n) === section)

test('a device sign-in shows its code on the clicked tile and says copied only once the write worked', async () => {
  slots.length = 0
  opened.length = 0
  let finishCopy = null
  const written = []
  clipboard.writeText = (text) => { written.push(text); return new Promise((resolve) => { finishCopy = resolve }) }
  const pending = github(devicePending('WDJB-MJHT'))
  const actions = { connectorConnect: () => Promise.resolve({ connectors: [pending] }) }
  const page = pageWith(github(), actions)
  renderPage(page)
  sectionButton('Developer', 'Connect').props.onClick()
  // The host's update reaches the page while the clipboard write is still running.
  page.roster = pageWith(pending).roster
  await flush()
  rerender()
  assert.deepEqual(written, ['WDJB-MJHT'])
  assert.deepEqual(opened, [], 'the page waits for the clipboard: it takes the focus as it opens')
  assert.equal(has('bt-connector-code').length, 1, 'one tile draws the code')
  assert.equal(flatten(has('bt-connector-code')[0]).join(''), 'WDJB-MJHT')
  assert.equal(sectionOf(has('bt-connector-code')[0]), 'Developer', 'on the tile that was clicked')
  assert.match(pageText(), /github\.com\/login\/device/)
  assert.doesNotMatch(pageText(), /Copied to clipboard/)
  finishCopy()
  await flush()
  rerender()
  assert.match(pageText(), /Copied to clipboard/)
  assert.deepEqual(opened.slice(-1), ['https://github.com/login/device'])
})

test('a refused clipboard write shows no copied hint and the Copy button can still do it', async () => {
  slots.length = 0
  clipboard.writeText = () => Promise.reject(new Error('Document is not focused'))
  const pending = github(devicePending('REFU-SED1'))
  const page = pageWith(github(), { connectorConnect: () => Promise.resolve({ connectors: [pending] }) })
  renderPage(page)
  sectionButton('Recommended', 'Connect').props.onClick()
  await flush()
  page.roster = pageWith(pending).roster
  await flush()
  rerender()
  assert.equal(flatten(has('bt-connector-code')[0]).join(''), 'REFU-SED1')
  assert.doesNotMatch(pageText(), /Copied to clipboard/)
  clipboard.writeText = () => Promise.resolve()
  click('Copy')
  await flush()
  rerender()
  assert.match(pageText(), /Copied to clipboard/)
})

test('a sign-in found after a reload is drawn once, and a browser sign-in says where to finish', () => {
  slots.length = 0
  renderPage(pageWith(github(devicePending('RELO-ADED'))))
  assert.equal(has('bt-connector-code').length, 1)
  assert.equal(sectionOf(has('bt-connector-code')[0]), 'Recommended')
  slots.length = 0
  renderPage(pageWith(github({ state: 'connecting', pending: { kind: 'browser', url: 'https://github.com/login/oauth' } })))
  assert.equal(pageText().split('Finish signing in in your browser.').length - 1, 1)
})

test('the client form says where to allow the redirect URL before the client is pasted', () => {
  const sent = []
  const slack = {
    id: 'slack', name: 'Slack', state: 'needs-client',
    auth: { kind: 'oauth', clientSetup: { kind: 'slack', appUrl: 'https://api.slack.com/apps' } },
    redirectUri: 'http://127.0.0.1:38517/callback',
  }
  const drawRow = (connector, actions) => {
    slots.length = 0
    active = () => expand(ConnectorRow({ connector, actions }))
    rerender()
  }
  drawRow(slack, { connectorClient: (id, clientId, clientSecret) => { sent.push({ id, clientId, clientSecret }); return Promise.resolve({ connectors: [] }) } })
  const setup = collect(node => node.props?.className === 'bt-connector-setup')[0]
  assert.ok(setup, 'setup hint')
  assert.equal(collect(node => node.props?.className === 'bt-connector-actions').length, 0, 'no duplicate Connect button while ClientPanel is open')
  const text = flatten(setup).join(' ')
  // Slack names the place to configure, the address to allow, and what to turn on.
  assert.match(text, /OAuth & Permissions at api\.slack\.com\/apps/)
  assert.match(text, /http:\/\/127\.0\.0\.1:38517\/callback/)
  assert.match(text, /MCP features and scopes/)
  assert.match(text, /Copy the Client ID and Client Secret here\./)
  opened.length = 0
  click('Open app settings')
  assert.equal(opened[0], 'https://api.slack.com/apps')
  fill('Client ID', 'cid-1')
  click('Continue')
  assert.deepEqual(sent, [{ id: 'slack', clientId: 'cid-1', clientSecret: undefined }])
  // A service without its own steps still names the address its app has to allow.
  drawRow({ ...slack, id: 'notion', name: 'Notion', auth: { kind: 'oauth' } }, {})
  assert.match(flatten(collect(node => node.props?.className === 'bt-connector-setup')[0]).join(' '), /In the app settings, add this redirect URL:/)
})

test('BotConnectors reflects mail.offFor and preserves other Bots when toggling Mailbox', () => {
  const calls = []
  const actions = { connectorSet: (id, patch) => { calls.push({ id, patch }); return Promise.resolve() } }
  const run = promise => promise
  const drawBot = (bot, offFor) => {
    slots.length = 0
    active = () => expand(BotConnectors({
      bot,
      roster: { connectors: { connectors: [], mail: { accounts: [{ id: 'a1', address: 'me@example.com' }], offFor } } },
      actions,
      run,
    }))
    rerender()
  }

  // Bot b1 already has mail off; Bot b2 sees Mailbox as on and turning b2 off keeps b1 in offFor.
  drawBot({ id: 'b2' }, ['b1'])
  const mailSwitch = () => collect(node => node.props?.role === 'switch')[0]
  assert.equal(mailSwitch().props['aria-checked'], true)
  mailSwitch().props.onClick()
  assert.deepEqual(structuredClone(calls), [{ id: 'mail', patch: { offFor: ['b1', 'b2'] } }])

  // Once the host returns mail.offFor including b2, the switch renders off and toggling it back on keeps b1 off.
  calls.length = 0
  drawBot({ id: 'b2' }, ['b1', 'b2'])
  assert.equal(mailSwitch().props['aria-checked'], false)
  mailSwitch().props.onClick()
  assert.deepEqual(structuredClone(calls), [{ id: 'mail', patch: { offFor: ['b1'] } }])
})

test('ConnectorsPage disables ConnectorRow actions in detail and connected views when readOnly', () => {
  const calls = []
  const actions = {
    connectorConnect: (id) => { calls.push(['connect', id]); return Promise.resolve() },
    connectorDisconnect: (id) => { calls.push(['disconnect', id]); return Promise.resolve() },
    connectorSet: (id, patch) => { calls.push(['set', id, patch]); return Promise.resolve() },
  }
  const github = {
    id: 'github',
    name: 'GitHub',
    category: 'dev',
    state: 'off',
    auth: { kind: 'oauth', token: true, client: { id: 'cid' } },
  }
  const slack = {
    id: 'slack',
    name: 'Slack',
    category: 'work',
    state: 'ready',
    readOnly: false,
  }
  slots.length = 0
  renderPage({
    roster: {
      readOnly: 'Another window holds this team',
      connectors: { connectors: [github, slack], mail: { accounts: [] } },
    },
    actions,
  })
  // Click GitHub tile to open its detail view (renders ConnectorRow).
  const tileMain = collect(n => n.type === 'button' && n.props?.className === 'bt-app-main' && flatten(n).join('').includes('GitHub'))[0]
  assert.ok(tileMain, 'GitHub tile opens detail')
  tileMain.props.onClick()
  const connectBtn = collect(n => n.type === 'button' && flatten(n).join('') === 'Connect')[0]
  const tokenBtn = collect(n => n.type === 'button' && flatten(n).join('') === 'Use a token instead')[0]
  assert.ok(connectBtn, 'detail Connect button rendered')
  assert.equal(connectBtn.props.disabled, true, 'detail Connect button disabled in read-only mode')
  assert.equal(tokenBtn?.props.disabled, true, 'Use a token instead disabled in read-only mode')
  connectBtn.props.onClick?.()
  tokenBtn?.props.onClick?.()
  assert.deepEqual(calls, [], 'read-only detail actions never fire host calls')

  // Direct ConnectorRow for a ready connector also disables Disconnect and Read-only switch.
  slots.length = 0
  active = () => expand(ConnectorRow({ connector: slack, actions, readOnly: true }))
  rerender()
  const disconnectBtn = collect(n => n.type === 'button' && flatten(n).join('') === 'Disconnect')[0]
  const roSwitch = collect(n => n.props?.role === 'switch')[0]
  assert.equal(disconnectBtn?.props.disabled, true, 'Disconnect disabled in read-only mode')
  assert.equal(roSwitch?.props.disabled, true, 'Read-only switch disabled in read-only mode')
})

test('BotConnectors drawer hides inapplicable MCP connectors without a note for local CLI routes while keeping Mailbox interactive', () => {
  const calls = []
  const actions = { connectorSet: (id, patch) => { calls.push({ id, patch }); return Promise.resolve() } }
  const run = promise => promise
  const connectors = {
    connectors: [{ id: 'github', name: 'GitHub', state: 'ready', offFor: [] }],
    mail: { accounts: [{ id: 'a1', address: 'me@example.com' }], offFor: [] },
  }
  const draw = (bot, data = connectors) => {
    slots.length = 0
    active = () => expand(BotConnectors({ bot, roster: { connectors: data }, actions, run }))
    rerender()
  }

  // Local CLI route in DetailsDrawer (no Card): only bridged Mailbox is shown; no GitHub toggle and no .bt-note.
  draw({ id: 'b1', model: 'local-codex-cli/default', engine: 'local-codex-cli' })
  const switches = collect(node => node.props?.role === 'switch')
  assert.deepEqual(
    switches.map(node => [node.props['aria-label'], node.props['aria-checked'], node.props.disabled]),
    [['Mailbox', true, false]],
  )
  assert.equal(collect(node => node.props?.className === 'bt-note').length, 0)
  switches[0].props.onClick()
  assert.deepEqual(structuredClone(calls), [{ id: 'mail', patch: { offFor: ['b1'] } }])

  // Custom ACP route without Mailbox or bridged connectors omits the Connectors section entirely (no empty shell).
  calls.length = 0
  draw({ id: 'b2', model: 'local-acp-agent-1/default' }, { connectors: connectors.connectors, mail: { accounts: [] } })
  assert.equal(collect(node => node.props?.role === 'switch').length, 0)
  assert.equal(collect(node => node.props?.className === 'bt-drawer-model').length, 0)
  assert.equal(collect(node => node.props?.className === 'bt-note').length, 0)

  // Non-local model route (including explicit engine: 'dsh') keeps MCP switches interactive with no note.
  draw({ id: 'b1', model: 'deepseek/deepseek-chat', engine: 'dsh' })
  const dshSwitches = collect(node => node.props?.role === 'switch')
  assert.deepEqual(
    dshSwitches.map(node => [node.props['aria-label'], node.props['aria-checked'], node.props.disabled]),
    [['GitHub', true, false], ['Mailbox', true, false]],
  )
  assert.equal(collect(node => node.props?.className === 'bt-note').length, 0)
  dshSwitches[0].props.onClick()
  assert.deepEqual(structuredClone(calls), [{ id: 'github', patch: { offFor: ['b1'] } }])
})

test('BotConnectors keeps native X connector interactive on local CLI routes while hiding unbridged MCP connectors', () => {
  const calls = []
  const actions = { connectorSet: (id, patch) => { calls.push({ id, patch }); return Promise.resolve() } }
  const run = promise => promise
  const connectors = {
    connectors: [
      { id: 'x', name: 'X', state: 'ready', offFor: [] },
      { id: 'github', name: 'GitHub', state: 'ready', offFor: [] },
    ],
    mail: { accounts: [] },
  }
  slots.length = 0
  active = () => expand(BotConnectors({ bot: { id: 'b1', model: 'local-codex-cli/default', engine: 'local-codex-cli' }, roster: { connectors }, actions, run }))
  rerender()
  const switches = collect(node => node.props?.role === 'switch')
  assert.deepEqual(
    switches.map(node => [node.props['aria-label'], node.props['aria-checked'], node.props.disabled]),
    [['X', true, false]],
  )
  assert.equal(collect(node => node.props?.className === 'bt-note').length, 0)
  switches[0].props.onClick()
  assert.deepEqual(structuredClone(calls), [{ id: 'x', patch: { offFor: ['b1'] } }])
})

test('X connector row shows live download progress with Cancel, Sign in again without terminal command, and custom CLI path on demand', async () => {
  const saved = []
  const canceled = []
  const connected = []
  const actions = {
    connectorConnect: (id, body) => { connected.push({ id, body }); return Promise.resolve({ connectors: [] }) },
    connectorCancel: (id) => { canceled.push(id); return Promise.resolve() },
    connectorRetry: () => Promise.resolve(),
    connectorDisconnect: () => Promise.resolve(),
    connectorSet: (id, patch) => { saved.push({ id, patch }); return Promise.resolve() },
  }
  const downloading = {
    id: 'x',
    name: 'X',
    category: 'search',
    about: 'Search public X posts, profiles, and threads',
    auth: { kind: 'cli', cli: 'grok' },
    mode: 'cli',
    state: 'connecting',
    offFor: [],
    tools: 0,
    cli: { installed: false, version: null, signedIn: false, model: '', command: '', setup: { phase: 'downloading', version: '1.0.106', progress: 42 } },
  }
  slots.length = 0
  active = () => expand(ConnectorRow({ connector: downloading, actions }))
  rerender()
  assert.ok(flatten(concrete).join(' ').includes('Downloading Grok CLI… 42%'))
  assert.equal(collect(n => n.type === 'code' && flatten(n).join('') === 'grok login').length, 0)
  click('Cancel')
  await flush()
  assert.deepEqual(canceled, ['x'])

  const needsSignIn = {
    id: 'x',
    name: 'X',
    category: 'search',
    about: 'Search public X posts, profiles, and threads',
    auth: { kind: 'cli', cli: 'grok' },
    mode: 'cli',
    state: 'needs-sign-in',
    error: 'Grok CLI is not signed in.',
    offFor: [],
    tools: 0,
    cli: { installed: true, version: '1.0.106', signedIn: false, model: '', command: '' },
  }
  slots.length = 0
  active = () => expand(ConnectorRow({ connector: needsSignIn, actions }))
  rerender()
  assert.equal(collect(n => n.type === 'code' && flatten(n).join('') === 'grok login').length, 0, 'X connector must not tell users to run grok login in a terminal')
  assert.equal(collect(n => n.type === 'input' && n.props?.['aria-label'] === 'Model').length, 0, 'X connector must not show a model input')
  assert.equal(collect(n => n.type === 'input' && n.props?.['aria-label'] === 'Grok CLI path').length, 0, 'CLI path input stays hidden until toggled')
  click('Sign in again')
  await flush()
  assert.deepEqual(structuredClone(connected), [{ id: 'x', body: { mode: 'cli' } }])
  click('Custom CLI path')
  fill('Grok CLI path', '/usr/local/bin/grok')
  click('Save')
  await flush()
  assert.deepEqual(structuredClone(saved), [{ id: 'x', patch: { command: '/usr/local/bin/grok' } }])
})

test('X connector tile opens dual-mode detail view supporting both Grok CLI managed install and X Platform API Bearer Token', async () => {
  const connectCalls = []
  const xApp = {
    id: 'x',
    name: 'X',
    category: 'search',
    about: 'Search public X posts, profiles, and threads',
    auth: { kind: 'cli', cli: 'grok' },
    mode: 'cli',
    consoleUrl: 'https://console.x.com',
    bridged: true,
    state: 'off',
    offFor: [],
    tools: 0,
    cli: { installed: false, version: null, signedIn: false, model: '', command: '/bad/grok' },
  }
  const pageProps = {
    roster: { connectors: { connectors: [xApp], mail: { accounts: [], google: false } } },
    actions: {
      connectorConnect: (id, body) => {
        connectCalls.push({ id, body })
        if (body?.mode === 'api') return Promise.resolve({ connectors: [{ ...xApp, state: 'ready', mode: 'api', account: 'X Platform API', tools: 3 }] })
        if (body?.install === true) return Promise.resolve({ connectors: [{ ...xApp, state: 'connecting', cli: { ...xApp.cli, command: '', setup: { phase: 'downloading', progress: 0 } } }] })
        return Promise.reject(new Error('Grok CLI (/bad/grok) was not found on PATH.'))
      },
      connectorCancel: () => Promise.resolve(),
      connectorRetry: () => Promise.resolve(),
      connectorDisconnect: () => Promise.resolve(),
      connectorSet: () => Promise.resolve(),
    },
  }
  slots.length = 0
  renderPage(pageProps)
  const xTile = collect(n => n.props?.className === 'bt-app' && flatten(n).includes('X'))[0]
  assert.ok(xTile, 'X app tile rendered')
  const xConnectBtn = (() => {
    let found = null
    const walk = (node) => {
      if (!node || typeof node !== 'object') return
      if (Array.isArray(node)) { node.forEach(walk); return }
      if (node.type === 'button' && flatten(node).join('') === 'Connect') found = node
      walk(node.props?.children)
    }
    walk(xTile)
    return found
  })()
  assert.ok(xConnectBtn, 'X tile Connect button')
  // Clicking Connect on the tile opens the X detail view so user can choose Grok CLI or X Platform API.
  xConnectBtn.props.onClick()
  await flush()
  assert.ok(collect(n => n.type === 'button' && flatten(n).join('') === 'Grok CLI').length === 1)
  assert.ok(collect(n => n.type === 'button' && flatten(n).join('') === 'X Platform API').length === 1)
  assert.ok(collect(n => n.type === 'button' && flatten(n).join('') === 'Install Grok CLI').length === 1)
  opened.length = 0
  click('Install Grok CLI')
  await flush()
  assert.deepEqual(opened, [], 'Install Grok CLI must install in DS Bot instead of opening grok.com')
  assert.deepEqual(structuredClone(connectCalls.at(-1)), { id: 'x', body: { mode: 'cli', install: true } })

  // Switch to X Platform API mode -> defaults to full OAuth 2.0 (Client ID, secret, DM toggle, Sign in with X).
  click('X Platform API')
  click('Open X Developer Console')
  assert.deepEqual(opened, ['https://console.x.com'])
  fill('Client ID', 'x-oauth-client-1')
  fill('Client secret (optional)', 'x-oauth-secret-1')
  click('Sign in with X')
  await flush()
  assert.deepEqual(structuredClone(connectCalls.at(-1)), {
    id: 'x',
    body: { mode: 'oauth', clientId: 'x-oauth-client-1', includeDms: false, clientSecret: 'x-oauth-secret-1' },
  })

  // Can also switch cleanly to App-Only Bearer Token quick read-only mode.
  click('Use Bearer Token instead')
  fill('X API Bearer Token', 'AAAA-DEMO-TOKEN')
  click('Connect')
  await flush()
  assert.deepEqual(structuredClone(connectCalls.at(-1)), { id: 'x', body: { mode: 'api', bearerToken: 'AAAA-DEMO-TOKEN' } })
})

test('signing-in catalog tiles contain BrowserPanel without overflowing and keep Open again + Cancel grouped', async () => {
  // CSS containment invariants: border-box prevents padding-left:48px + flex-basis:100%
  // from overflowing the right border of compact 2-column .bt-app[data-signing] tiles,
  // and form rows wrap cleanly with shrinkable inputs.
  assert.match(SHELL_CSS, /\.bt-connector-form\{[^}]*box-sizing:border-box[^}]*min-width:0/)
  assert.match(SHELL_CSS, /\.bt-connector-form-row\{[^}]*flex-wrap:wrap[^}]*min-width:0/)
  assert.match(SHELL_CSS, /\.bt-connector-form-row>\.bt-input\{[^}]*flex:1 1 160px;min-width:0/)
  assert.match(SHELL_CSS, /\.bt-connector-form-actions\{flex:none;display:inline-flex;align-items:center;gap:8px\}/)
  assert.match(SHELL_CSS, /\.bt-cloud-manual\{[^}]*flex-wrap:wrap/)
  assert.match(SHELL_CSS, /\.bt-cloud-manual-input\{flex:1 1 160px;min-width:0\}/)
  assert.match(CONNECTORS_PAGE_CSS, /\.bt-app\[data-signing\] \.bt-app-main\{flex-basis:100%;min-height:39px\}/)
  assert.match(CONNECTORS_PAGE_CSS, /\.bt-app\[data-signing\] \.bt-connector-form\{flex:1 0 100%;min-width:0;padding-left:0\}/)
  // Same-class 100% + horizontal-padding rules across settings/chat stay border-box contained.
  assert.match(readFileSync(join(PLUGIN, 'src/client/providers-page.js'), 'utf8'), /\.bt-pv-confirm\{[^}]*width:100%;box-sizing:border-box/)
  assert.match(readFileSync(join(PLUGIN, 'src/client/providers-page.js'), 'utf8'), /\.bt-xai-plan-sub \.bt-connector-form-row>:first-child\{flex:1 1 160px;min-width:0\}/)
  assert.match(readFileSync(join(PLUGIN, 'src/client/appearance-page.js'), 'utf8'), /\.bt-look-warn\{flex-basis:100%;box-sizing:border-box;padding-left:32px/)
  assert.match(readFileSync(join(PLUGIN, 'src/client/bot-settings.js'), 'utf8'), /\.bt-look-warn\{flex-basis:100%;box-sizing:border-box;padding-left:32px/)
  assert.match(readFileSync(join(PLUGIN, 'src/client/ui/deep-view.js'), 'utf8'), /\.bt-fail-row \.dsb-tool-summary\{[^}]*flex:1 0 100%;box-sizing:border-box/)

  const calls = []
  const figma = {
    id: 'figma',
    name: 'Figma',
    category: 'design',
    state: 'connecting',
    auth: { kind: 'oauth' },
    pending: { kind: 'browser', url: 'https://www.figma.com/oauth/mcp?state=test' },
  }
  slots.length = 0
  opened.length = 0
  renderPage({
    roster: { connectors: { connectors: [figma], mail: { accounts: [] } } },
    actions: {
      connectorCancel: (id) => { calls.push(['cancel', id]); return Promise.resolve() },
      connectorSignInCode: (id, code) => { calls.push(['code', id, code]); return Promise.resolve() },
    },
  })

  // Instruction text sits above the action row, and Open again + Cancel stay grouped inside .bt-connector-form-actions.
  const actionGroups = collect(n => n.props?.className === 'bt-connector-form-actions')
  assert.equal(actionGroups.length, 1)
  assert.deepEqual(flatten(actionGroups[0]), ['Open again', 'Cancel'])

  click('Open again')
  assert.deepEqual(opened, ['https://www.figma.com/oauth/mcp?state=test'])

  // Switching to manual callback paste keeps Open again + Cancel grouped and submits pasted redirect URLs.
  click('Did not come back here?')
  assert.equal(collect(n => n.props?.className === 'bt-connector-form-actions').length, 1)
  fill('Paste the address you land on', 'http://127.0.0.1:38517/callback?code=abc')
  click('Finish sign-in')
  await flush()
  assert.deepEqual(calls, [['code', 'figma', 'http://127.0.0.1:38517/callback?code=abc']])

  click('Cancel')
  await flush()
  assert.deepEqual(calls.at(-1), ['cancel', 'figma'])
})

test('public#1217: allowlisted Figma connector stays out of Recommended and opens local-server guidance instead of a dead-end client form', async () => {
  const calls = []
  const figma = {
    id: 'figma',
    name: 'Figma',
    category: 'design',
    about: 'Design files, components, and comments',
    state: 'off',
    auth: {
      kind: 'oauth',
      allowlist: {
        localUrl: 'http://127.0.0.1:3845/mcp',
        docsUrl: 'https://developers.figma.com/docs/figma-mcp-server/local-server-installation/',
      },
    },
  }
  const context7 = {
    id: 'context7',
    name: 'Context7',
    category: 'docs',
    about: 'Library documentation and code examples',
    state: 'off',
    auth: { kind: 'none' },
  }
  slots.length = 0
  opened.length = 0
  renderPage({
    roster: { connectors: { connectors: [figma, context7], mail: { accounts: [] } } },
    actions: {
      connectorConnect: (id) => { calls.push(['connect', id]); return Promise.resolve({ connectors: [] }) },
      connectorAdd: (payload) => { calls.push(['add', payload]); return Promise.resolve({ connectors: [] }) },
    },
  })

  // Figma is not in Recommended; Context7 takes the 6th Recommended slot.
  const sections = collect(n => n.type === 'section' && n.props?.className === 'bt-app-section')
  const recommended = sections.find(s => flatten(s).includes('Recommended'))
  assert.ok(recommended)
  assert.ok(!flatten(recommended).includes('Figma'), 'Figma is removed from Recommended while remote MCP is allowlist-only')
  assert.ok(flatten(recommended).includes('Context7'))

  // Design tile shows Remote MCP unavailable + Open (no OAuth connect attempt).
  const design = sections.find(s => flatten(s).includes('Design'))
  assert.ok(design)
  assert.ok(flatten(design).includes('Remote MCP unavailable'))
  const openBtn = collect(n => n.type === 'button' && flatten(n).join('') === 'Open')[0]
  assert.ok(openBtn, 'allowlisted tile shows Open instead of Connect')
  openBtn.props.onClick()
  assert.deepEqual(calls, [], 'opening an allowlisted connector never triggers OAuth DCR')

  // Detail view shows local-server guidance and never shows Connect or Client ID inputs.
  const detailText = flatten(concrete).join(' ')
  assert.match(detailText, /Figma remote MCP only allows approved clients\./)
  assert.match(detailText, /http:\/\/127\.0\.0\.1:3845\/mcp/)
  assert.equal(collect(n => n.type === 'button' && flatten(n).join('') === 'Connect').length, 0)
  assert.equal(collect(n => n.type === 'input' && n.props?.placeholder === 'Client ID').length, 0)

  click('Official help')
  assert.deepEqual(opened, ['https://developers.figma.com/docs/figma-mcp-server/local-server-installation/'])

  // Clicking Add local server opens the Custom server form prefilled with Figma Local + loopback URL.
  click('Add local server')
  const nameInput = collect(n => n.type === 'input' && n.props?.placeholder === 'Name')[0]
  const urlInput = collect(n => n.type === 'input' && n.props?.placeholder === 'https://…')[0]
  assert.equal(nameInput?.props?.value, 'Figma Local')
  assert.equal(urlInput?.props?.value, 'http://127.0.0.1:3845/mcp')

  click('Add')
  await flush()
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], 'add')
  assert.equal(calls[0][1].name, 'Figma Local')
  assert.equal(calls[0][1].url, 'http://127.0.0.1:3845/mcp')
  assert.equal(calls[0][1].oauth, undefined)

  // Legacy stored Figma row in needs-sign-in hides Sign in again, keeps Disconnect, and shows local-server guidance.
  const expiredCalls = []
  slots.length = 0
  renderPage({
    roster: { connectors: { connectors: [{ ...figma, state: 'needs-sign-in' }], mail: { accounts: [] } } },
    actions: {
      connectorConnect: (id) => { expiredCalls.push(['connect', id]); return Promise.resolve({ connectors: [] }) },
      connectorDisconnect: (id) => { expiredCalls.push(['disconnect', id]); return Promise.resolve({ connectors: [] }) },
    },
  })
  const expiredTileText = flatten(concrete).join(' ')
  assert.match(expiredTileText, /Remote MCP unavailable/)
  assert.doesNotMatch(expiredTileText, /Sign in again/)
  click('Open')
  const expiredDetailText = flatten(concrete).join(' ')
  assert.match(expiredDetailText, /Figma remote MCP only allows approved clients\./)
  assert.match(expiredDetailText, /Add local server/)
  assert.equal(collect(n => n.type === 'button' && flatten(n).join('') === 'Sign in again').length, 0)
  click('Disconnect')
  await flush()
  assert.equal(expiredCalls.length, 1)
  assert.equal(expiredCalls[0][0], 'disconnect')
  assert.equal(expiredCalls[0][1], 'figma')
})
