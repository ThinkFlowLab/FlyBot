// A minimal OpenCode-shaped ACP peer for cold-probe tests: the default model
// has no thought_level config; switching model reveals that model's levels.
// Flags:
//   --default-thoughts       the default model advertises session-wide levels
//   --variants               the catalog also lists <base>-<tier> variant entries
//   --refuse-set-config      session/set_config_option fails with -32601
//   --bare-set-config        session/set_config_option answers a bare {}
//   --bare-after-first       the second model switch answers a bare {} (late bare acknowledgement)
//   --exit-on-set-config     the process dies on the first model switch
//   --slow-set-config        model switches answer after a delay
//   --count-file <path>      append one line per session/set_config_option
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const argAfter = flag => {
  const index = process.argv.indexOf(flag)
  return index === -1 ? undefined : process.argv[index + 1]
}
const countFile = argAfter('--count-file')
const refuseSetConfig = process.argv.includes('--refuse-set-config')
const bareSetConfig = process.argv.includes('--bare-set-config')
const bareAfterFirst = process.argv.includes('--bare-after-first')
const exitOnSetConfig = process.argv.includes('--exit-on-set-config')
const slowSetConfig = process.argv.includes('--slow-set-config')
const withVariants = process.argv.includes('--variants')
const defaultModelEfforts = process.argv.includes('--default-thoughts')
  ? ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'default']
  : []
const MODELS = [
  { id: 'opencode/big-pickle', name: 'Big Pickle', efforts: defaultModelEfforts },
  { id: 'opencode-go/deepseek-v4.1-flash', name: 'DeepSeek v4.1 Flash', efforts: ['low', 'high', 'max'] },
  { id: 'opencode-go/no-thinking', name: 'No Thinking', efforts: [] },
]
const MODES = ['build', 'plan']
const sessions = new Map()
let nextId = 0
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const count = () => {
  if (countFile !== undefined) {
    try { appendFileSync(countFile, 'set_config_option\n') } catch {}
  }
}

// `<base>-<tier>` entries as variant-style CLIs (or stale partial listings)
// expose them; they sit next to the plain model ids in the session's catalog.
const VARIANT_ENTRIES = withVariants
  ? [
      { modelId: 'community/o3-mini-low', name: 'O3 Mini Low' },
      { modelId: 'community/o3-mini-high', name: 'O3 Mini High' },
    ]
  : []
const availableModelsOf = () => [
  ...MODELS.map(entry => ({ modelId: entry.id, name: entry.name })),
  ...VARIANT_ENTRIES,
]

const send = message => process.stdout.write(`${JSON.stringify(message)}\n`)
const reply = (id, result) => send({ jsonrpc: '2.0', id, result })
const fail = (id, message) => send({ jsonrpc: '2.0', id, error: { code: -32602, message } })
const modelOf = session => MODELS.find(model => model.id === session.model) ?? MODELS[0]
const effortOptions = efforts => efforts.map(value => ({ value, name: value }))
const configOptionsOf = (session) => {
  const model = modelOf(session)
  return [
    {
      id: 'model', category: 'model', name: 'Model', currentValue: model.id,
      options: MODELS.map(entry => ({ value: entry.id, name: entry.name })),
    },
    ...(model.efforts.length > 0 ? [{
      id: 'thought_level', category: 'thought_level', name: 'Thinking Level',
      currentValue: session.effort ?? model.efforts[0], options: effortOptions(model.efforts),
    }] : []),
    { id: 'mode', category: 'mode', name: 'Mode', currentValue: session.mode, options: MODES.map(value => ({ value, name: value })) },
  ]
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
for await (const line of rl) {
  if (line.trim() === '') continue
  let message
  try { message = JSON.parse(line) } catch { continue }
  const { id, method, params } = message
  if (id === undefined) continue
  switch (method) {
    case 'initialize':
      reply(id, {
        protocolVersion: 1,
        agentCapabilities: {
          mcpCapabilities: { http: false, sse: false },
          sessionCapabilities: { close: {} },
          promptCapabilities: { image: false },
        },
        authMethods: [],
      })
      break
    case 'session/new': {
      const session = { id: `opencode-${++nextId}`, model: MODELS[0].id, mode: MODES[0], effort: undefined }
      sessions.set(session.id, session)
      reply(id, {
        sessionId: session.id,
        configOptions: configOptionsOf(session),
        models: { availableModels: availableModelsOf() },
      })
      break
    }
    case 'session/set_config_option': {
      count()
      if (params?.configId === 'model') {
        if (exitOnSetConfig) process.exit(0)
        if (slowSetConfig) await delay(2_000)
      }
      if (refuseSetConfig) { send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } }); break }
      if (bareSetConfig) { reply(id, {}); break }
      const session = sessions.get(params?.sessionId)
      if (session === undefined) { fail(id, 'unknown session'); break }
      if (params.configId === 'model') {
        if (!MODELS.some(model => model.id === params.value)) { fail(id, `unknown model ${params.value}`); break }
        session.model = params.value
        session.effort = undefined
      } else if (params.configId === 'thought_level') {
        if (!modelOf(session).efforts.includes(params.value)) { fail(id, `unknown thought_level ${params.value}`); break }
        session.effort = params.value
      } else if (params.configId === 'mode') {
        if (!MODES.includes(params.value)) { fail(id, `unknown mode ${params.value}`); break }
        session.mode = params.value
      }
      if (params.configId === 'model' && bareAfterFirst) {
        session.bareSwitches = (session.bareSwitches ?? 0) + 1
        if (session.bareSwitches > 1) { reply(id, {}); break }
      }
      reply(id, { configOptions: configOptionsOf(session) })
      break
    }
    case 'session/close':
      sessions.delete(params?.sessionId)
      reply(id, {})
      break
    default:
      fail(id, 'Method not found')
  }
}
