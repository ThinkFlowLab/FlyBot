// Built-in provider presets, directory metadata, popular-grid ordering, and official
// API key links for Settings → Models → Providers. Presets supply defaults for providers
// that DSH's llm-pi-ai catalog does not ship natively, written as standard declared routes
// so DSH itself is never patched and configured users keep working even if a preset changes.

const freezeCompatByApi = map => Object.freeze(
  Object.fromEntries(Object.entries(map).map(([api, switches]) => [api, Object.freeze({ ...switches })])),
)

const freezeModels = list => Object.freeze(list.map(model => Object.freeze({
  ...model,
  ...(Array.isArray(model.input) ? { input: Object.freeze([...model.input]) } : {}),
  ...(model.reasoningEfforts && typeof model.reasoningEfforts === 'object'
    ? { reasoningEfforts: Object.freeze({ ...model.reasoningEfforts }) }
    : {}),
  ...(model.compatByApi && typeof model.compatByApi === 'object'
    ? { compatByApi: freezeCompatByApi(model.compatByApi) }
    : {}),
})))

const EFFORTS_STANDARD = Object.freeze({ low: 'low', medium: 'medium', high: 'high' })
const EFFORTS_LOW_HIGH_MAX = Object.freeze({ low: 'low', high: 'high', max: 'max' })
const EFFORTS_GLM52 = Object.freeze({ off: 'none', high: 'high', max: 'max' })
const EFFORTS_TOGGLE = Object.freeze({ off: null, high: 'high' })
const EFFORTS_QWEN38 = Object.freeze({ low: 'low', medium: 'medium', xhigh: 'xhigh' })
const EFFORTS_MINIMAX_M31 = Object.freeze({ low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' })
const COMPAT_NO_EFFORT = freezeCompatByApi({ 'openai-completions': { supportsReasoningEffort: false } })
const COMPAT_ANTHROPIC_ADAPTIVE = freezeCompatByApi({ 'anthropic-messages': { forceAdaptiveThinking: true } })

const STEPFUN_MODELS = freezeModels([
  { id: 'step-5-preview', name: 'Step 5 Preview', contextWindow: 1000000, maxTokens: 65536, input: ['text', 'image'], reasoningEfforts: EFFORTS_STANDARD },
  { id: 'step-3.7-flash', name: 'Step 3.7 Flash', contextWindow: 262144, maxTokens: 65536, input: ['text', 'image'], reasoningEfforts: EFFORTS_STANDARD },
  { id: 'step-3.5-flash', name: 'Step 3.5 Flash', contextWindow: 262144, maxTokens: 65536, input: ['text'], reasoningEfforts: EFFORTS_STANDARD },
])

const MINIMAX_PLAN_MODELS = freezeModels([
  { id: 'MiniMax-M3.1-Flash', name: 'MiniMax M3.1 Flash', contextWindow: 1000000, maxTokens: 524288, input: ['text', 'image'], reasoningEfforts: EFFORTS_MINIMAX_M31, compatByApi: COMPAT_ANTHROPIC_ADAPTIVE },
  { id: 'MiniMax-M3', name: 'MiniMax M3', contextWindow: 1000000, maxTokens: 524288, input: ['text', 'image'], reasoningEfforts: EFFORTS_STANDARD },
  { id: 'MiniMax-M2.7', name: 'MiniMax M2.7', contextWindow: 204800, maxTokens: 131072, input: ['text'], reasoningEfforts: EFFORTS_STANDARD },
  { id: 'MiniMax-M2.7-highspeed', name: 'MiniMax M2.7 Highspeed', contextWindow: 204800, maxTokens: 131072, input: ['text'], reasoningEfforts: EFFORTS_STANDARD },
])

const ZAI_API_MODELS = freezeModels([
  { id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1000000, maxTokens: 131072, input: ['text'], reasoningEfforts: EFFORTS_LOW_HIGH_MAX },
  { id: 'glm-5.3-flash', name: 'GLM-5.3 Flash', contextWindow: 1000000, maxTokens: 131072, input: ['text', 'image'], reasoningEfforts: EFFORTS_LOW_HIGH_MAX },
  { id: 'glm-5.2', name: 'GLM-5.2', contextWindow: 1000000, maxTokens: 131072, input: ['text'], reasoningEfforts: EFFORTS_GLM52 },
  { id: 'glm-4.7', name: 'GLM-4.7', contextWindow: 204800, maxTokens: 131072, input: ['text'], reasoningEfforts: EFFORTS_TOGGLE, compatByApi: COMPAT_NO_EFFORT },
])

const KIMI_CODE_MODELS = freezeModels([
  { id: 'k3.1-pro', name: 'Kimi K3.1 Pro', contextWindow: 1048576, maxTokens: 1048576, input: ['text', 'image'], reasoningEfforts: EFFORTS_LOW_HIGH_MAX },
  { id: 'k3.1-pro-highspeed', name: 'Kimi K3.1 Pro Highspeed', contextWindow: 1048576, maxTokens: 1048576, input: ['text', 'image'], reasoningEfforts: EFFORTS_LOW_HIGH_MAX },
  { id: 'k3', name: 'Kimi K3', contextWindow: 1048576, maxTokens: 1048576, input: ['text', 'image'], reasoningEfforts: EFFORTS_LOW_HIGH_MAX },
  { id: 'kimi-for-coding', name: 'Kimi For Coding', contextWindow: 1048576, maxTokens: 32768, input: ['text', 'image'], reasoningEfforts: EFFORTS_LOW_HIGH_MAX },
])

const QWEN_API_MODELS = freezeModels([
  { id: 'qwen4-max-preview', name: 'Qwen4 Max Preview', contextWindow: 1000000, maxTokens: 393216, input: ['text', 'image'], reasoningEfforts: EFFORTS_QWEN38 },
  { id: 'qwen3.8-max', name: 'Qwen3.8 Max', contextWindow: 1000000, maxTokens: 131072, input: ['text', 'image'], reasoningEfforts: EFFORTS_QWEN38 },
  { id: 'qwen3.8-flash', name: 'Qwen3.8 Flash', contextWindow: 1000000, maxTokens: 131072, input: ['text', 'image'], reasoningEfforts: EFFORTS_QWEN38 },
  { id: 'qwen3.7-plus', name: 'Qwen3.7 Plus', contextWindow: 1000000, maxTokens: 65536, input: ['text', 'image'], reasoningEfforts: EFFORTS_TOGGLE, compatByApi: COMPAT_NO_EFFORT },
])

const VOLCENGINE_API_MODELS = freezeModels([
  { id: 'doubao-seed-2.1-pro', name: 'Doubao Seed 2.1 Pro', contextWindow: 262144, maxTokens: 65536, input: ['text', 'image'], reasoningEfforts: EFFORTS_STANDARD },
  { id: 'doubao-seed-2.1-lite', name: 'Doubao Seed 2.1 Lite', contextWindow: 262144, maxTokens: 65536, input: ['text', 'image'], reasoningEfforts: EFFORTS_STANDARD },
  { id: 'doubao-seed-2.0-code', name: 'Doubao Seed 2.0 Code', contextWindow: 262144, maxTokens: 65536, input: ['text', 'image'], reasoningEfforts: EFFORTS_STANDARD },
])

const VOLCENGINE_CODING_MODELS = freezeModels([
  { id: 'ark-code-latest', name: 'Ark Code Latest (Auto)', contextWindow: 262144, maxTokens: 65536, input: ['text', 'image'], reasoningEfforts: EFFORTS_STANDARD },
  { id: 'doubao-seed-2.0-code', name: 'Doubao Seed 2.0 Code', contextWindow: 262144, maxTokens: 65536, input: ['text', 'image'], reasoningEfforts: EFFORTS_STANDARD },
  { id: 'doubao-seed-2.1-pro', name: 'Doubao Seed 2.1 Pro', contextWindow: 262144, maxTokens: 65536, input: ['text', 'image'], reasoningEfforts: EFFORTS_STANDARD },
])

const BYTEPLUS_API_MODELS = freezeModels([
  { id: 'dola-seed-2.0-pro', name: 'Seed 2.0 Pro', contextWindow: 262144, maxTokens: 65536, input: ['text', 'image'], reasoningEfforts: EFFORTS_STANDARD },
  { id: 'doubao-seed-2.0-code', name: 'Seed 2.0 Code', contextWindow: 262144, maxTokens: 65536, input: ['text', 'image'], reasoningEfforts: EFFORTS_STANDARD },
])

const BYTEPLUS_CODING_MODELS = freezeModels([
  { id: 'ark-code-latest', name: 'Ark Code Latest (Auto)', contextWindow: 262144, maxTokens: 65536, input: ['text', 'image'], reasoningEfforts: EFFORTS_STANDARD },
  { id: 'dola-seed-2.0-pro', name: 'Seed 2.0 Pro', contextWindow: 262144, maxTokens: 65536, input: ['text', 'image'], reasoningEfforts: EFFORTS_STANDARD },
  { id: 'doubao-seed-2.0-code', name: 'Seed 2.0 Code', contextWindow: 262144, maxTokens: 65536, input: ['text', 'image'], reasoningEfforts: EFFORTS_STANDARD },
])

export const BUILTIN_PROVIDER_PRESETS = Object.freeze({
  modelgo: Object.freeze({
    id: 'modelgo',
    name: 'ModelGo',
    api: 'openai-completions',
    baseURL: 'https://api.modelgo.ai/v1',
    baseURLs: Object.freeze({
      'openai-completions': 'https://api.modelgo.ai/v1',
      'openai-responses': 'https://api.modelgo.ai/v1',
      'anthropic-messages': 'https://api.modelgo.ai',
    }),
    officialHosts: Object.freeze(['api.modelgo.ai']),
    keyUrl: 'https://modelgo.ai/?utm_source=dsbot&utm_medium=sponsorship&utm_content=app&campaign_id=dsbot&ad_group_id=app',
    sponsored: true,
  }),
  stepfun: Object.freeze({
    id: 'stepfun',
    name: 'StepFun',
    api: 'openai-completions',
    baseURL: 'https://api.stepfun.ai/v1',
    baseURLs: Object.freeze({
      'openai-completions': 'https://api.stepfun.ai/v1',
    }),
    officialHosts: Object.freeze(['api.stepfun.ai']),
    keyUrl: 'https://platform.stepfun.ai/interface-key',
    models: STEPFUN_MODELS,
  }),
  'stepfun-cn': Object.freeze({
    id: 'stepfun-cn',
    name: 'StepFun CN',
    api: 'openai-completions',
    baseURL: 'https://api.stepfun.com/v1',
    baseURLs: Object.freeze({
      'openai-completions': 'https://api.stepfun.com/v1',
    }),
    officialHosts: Object.freeze(['api.stepfun.com']),
    keyUrl: 'https://platform.stepfun.com/interface-key',
    models: STEPFUN_MODELS,
  }),
  'stepfun-plan': Object.freeze({
    id: 'stepfun-plan',
    name: 'StepFun Step Plan',
    api: 'openai-completions',
    baseURL: 'https://api.stepfun.ai/step_plan/v1',
    baseURLs: Object.freeze({
      'openai-completions': 'https://api.stepfun.ai/step_plan/v1',
      'anthropic-messages': 'https://api.stepfun.ai/step_plan',
    }),
    officialHosts: Object.freeze(['api.stepfun.ai']),
    keyUrl: 'https://platform.stepfun.ai/step-plan',
    models: STEPFUN_MODELS,
  }),
  'stepfun-plan-cn': Object.freeze({
    id: 'stepfun-plan-cn',
    name: 'StepFun Step Plan CN',
    api: 'openai-completions',
    baseURL: 'https://api.stepfun.com/step_plan/v1',
    baseURLs: Object.freeze({
      'openai-completions': 'https://api.stepfun.com/step_plan/v1',
      'anthropic-messages': 'https://api.stepfun.com/step_plan',
    }),
    officialHosts: Object.freeze(['api.stepfun.com']),
    keyUrl: 'https://platform.stepfun.com/step-plan',
    models: STEPFUN_MODELS,
  }),
  'minimax-token-plan': Object.freeze({
    id: 'minimax-token-plan',
    name: 'MiniMax Token Plan',
    api: 'anthropic-messages',
    baseURL: 'https://api.minimax.io/anthropic',
    baseURLs: Object.freeze({
      'anthropic-messages': 'https://api.minimax.io/anthropic',
      'openai-completions': 'https://api.minimax.io/v1',
    }),
    officialHosts: Object.freeze(['api.minimax.io']),
    keyUrl: 'https://platform.minimax.io/user-center/payment/coding-plan',
    models: MINIMAX_PLAN_MODELS,
  }),
  'minimax-token-plan-cn': Object.freeze({
    id: 'minimax-token-plan-cn',
    name: 'MiniMax Token Plan CN',
    api: 'anthropic-messages',
    baseURL: 'https://api.minimaxi.com/anthropic',
    baseURLs: Object.freeze({
      'anthropic-messages': 'https://api.minimaxi.com/anthropic',
      'openai-completions': 'https://api.minimaxi.com/v1',
    }),
    officialHosts: Object.freeze(['api.minimaxi.com']),
    keyUrl: 'https://platform.minimaxi.com/user-center/payment/coding-plan',
    models: MINIMAX_PLAN_MODELS,
  }),
  'zai-api': Object.freeze({
    id: 'zai-api',
    name: 'Z.AI',
    api: 'openai-completions',
    baseURL: 'https://api.z.ai/api/paas/v4',
    baseURLs: Object.freeze({
      'openai-completions': 'https://api.z.ai/api/paas/v4',
      'anthropic-messages': 'https://api.z.ai/api/anthropic',
    }),
    compat: Object.freeze({
      'openai-completions': Object.freeze({ thinkingFormat: 'zai', supportsReasoningEffort: true }),
    }),
    officialHosts: Object.freeze(['api.z.ai']),
    keyUrl: 'https://z.ai/manage-apikey/apikey-list',
    models: ZAI_API_MODELS,
  }),
  'zai-api-cn': Object.freeze({
    id: 'zai-api-cn',
    name: 'Zhipu (GLM) CN',
    api: 'openai-completions',
    baseURL: 'https://open.bigmodel.cn/api/paas/v4',
    baseURLs: Object.freeze({
      'openai-completions': 'https://open.bigmodel.cn/api/paas/v4',
      'anthropic-messages': 'https://open.bigmodel.cn/api/anthropic',
    }),
    compat: Object.freeze({
      'openai-completions': Object.freeze({ thinkingFormat: 'zai', supportsReasoningEffort: true }),
    }),
    officialHosts: Object.freeze(['open.bigmodel.cn']),
    keyUrl: 'https://open.bigmodel.cn/usercenter/proj-mgmt/apikeys',
    models: ZAI_API_MODELS,
  }),
  'kimi-coding-global': Object.freeze({
    id: 'kimi-coding-global',
    name: 'Kimi Code',
    api: 'openai-completions',
    baseURL: 'https://api.kimi.ai/coding/v1',
    baseURLs: Object.freeze({
      'openai-completions': 'https://api.kimi.ai/coding/v1',
      'anthropic-messages': 'https://api.kimi.ai/coding',
    }),
    compat: Object.freeze({
      'openai-completions': Object.freeze({ supportsReasoningEffort: true }),
    }),
    officialHosts: Object.freeze(['api.kimi.ai']),
    keyUrl: 'https://www.kimi.com/code/console',
    models: KIMI_CODE_MODELS,
  }),
  qwen: Object.freeze({
    id: 'qwen',
    name: 'Qwen (DashScope)',
    api: 'openai-completions',
    baseURL: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    baseURLs: Object.freeze({
      'openai-completions': 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    }),
    compat: Object.freeze({
      'openai-completions': Object.freeze({ thinkingFormat: 'qwen', supportsReasoningEffort: true }),
    }),
    officialHosts: Object.freeze(['dashscope-intl.aliyuncs.com']),
    keyUrl: 'https://modelstudio.console.alibabacloud.com/?tab=model#/api-key',
    models: QWEN_API_MODELS,
  }),
  'qwen-cn': Object.freeze({
    id: 'qwen-cn',
    name: 'Qwen (DashScope) CN',
    api: 'openai-completions',
    baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    baseURLs: Object.freeze({
      'openai-completions': 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    }),
    compat: Object.freeze({
      'openai-completions': Object.freeze({ thinkingFormat: 'qwen', supportsReasoningEffort: true }),
    }),
    officialHosts: Object.freeze(['dashscope.aliyuncs.com']),
    keyUrl: 'https://bailian.console.aliyun.com/?tab=model#/api-key',
    models: QWEN_API_MODELS,
  }),
  'volcengine-cn': Object.freeze({
    id: 'volcengine-cn',
    name: 'Volcengine Ark CN',
    api: 'openai-completions',
    baseURL: 'https://ark.cn-beijing.volces.com/api/v3',
    baseURLs: Object.freeze({
      'openai-completions': 'https://ark.cn-beijing.volces.com/api/v3',
    }),
    officialHosts: Object.freeze(['ark.cn-beijing.volces.com']),
    keyUrl: 'https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey',
    models: VOLCENGINE_API_MODELS,
  }),
  'volcengine-coding-cn': Object.freeze({
    id: 'volcengine-coding-cn',
    name: 'Volcengine Ark Coding Plan CN',
    api: 'openai-completions',
    baseURL: 'https://ark.cn-beijing.volces.com/api/coding/v3',
    baseURLs: Object.freeze({
      'openai-completions': 'https://ark.cn-beijing.volces.com/api/coding/v3',
      'anthropic-messages': 'https://ark.cn-beijing.volces.com/api/coding',
    }),
    officialHosts: Object.freeze(['ark.cn-beijing.volces.com']),
    keyUrl: 'https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey',
    models: VOLCENGINE_CODING_MODELS,
  }),
  byteplus: Object.freeze({
    id: 'byteplus',
    name: 'BytePlus ModelArk',
    api: 'openai-completions',
    baseURL: 'https://ark.ap-southeast.bytepluses.com/api/v3',
    baseURLs: Object.freeze({
      'openai-completions': 'https://ark.ap-southeast.bytepluses.com/api/v3',
    }),
    officialHosts: Object.freeze(['ark.ap-southeast.bytepluses.com']),
    keyUrl: 'https://console.byteplus.com/ark',
    models: BYTEPLUS_API_MODELS,
  }),
  'byteplus-coding': Object.freeze({
    id: 'byteplus-coding',
    name: 'BytePlus ModelArk Coding Plan',
    api: 'openai-completions',
    baseURL: 'https://ark.ap-southeast.bytepluses.com/api/coding/v3',
    baseURLs: Object.freeze({
      'openai-completions': 'https://ark.ap-southeast.bytepluses.com/api/coding/v3',
      'anthropic-messages': 'https://ark.ap-southeast.bytepluses.com/api/coding',
    }),
    officialHosts: Object.freeze(['ark.ap-southeast.bytepluses.com']),
    keyUrl: 'https://console.byteplus.com/ark',
    models: BYTEPLUS_CODING_MODELS,
  }),
  siliconflow: Object.freeze({
    id: 'siliconflow',
    name: 'SiliconFlow',
    api: 'openai-completions',
    baseURL: 'https://api.siliconflow.com/v1',
    baseURLs: Object.freeze({
      'openai-completions': 'https://api.siliconflow.com/v1',
    }),
    officialHosts: Object.freeze(['api.siliconflow.com']),
    keyUrl: 'https://cloud.siliconflow.com/account/ak',
  }),
  'siliconflow-cn': Object.freeze({
    id: 'siliconflow-cn',
    name: 'SiliconFlow CN',
    api: 'openai-completions',
    baseURL: 'https://api.siliconflow.cn/v1',
    baseURLs: Object.freeze({
      'openai-completions': 'https://api.siliconflow.cn/v1',
    }),
    officialHosts: Object.freeze(['api.siliconflow.cn']),
    keyUrl: 'https://cloud.siliconflow.cn/account/ak',
  }),
})

// DSH ships `openai-codex` as an OAuth-only pi-ai catalog entry without DS Bot's
// desktop ChatGPT relay. Hide it from the Add list in favor of `openai-chatgpt`
// (`ChatGPT Plan`), while leaving any already-configured `openai-codex` route intact.
export const HIDDEN_ADDABLE_PROVIDERS = new Set(['openai-codex'])

// Frequently used direct providers, subscription plans, and multi-model gateways;
// every entry stays optional and is only shown in the Popular grid while unconfigured.
export const POPULAR_PROVIDER_IDS = Object.freeze([
  'openai',
  'openrouter',
  'deepseek',
  'google',
  'opencode-go',
  'modelgo',
])

const POPULAR_RANK = new Map(POPULAR_PROVIDER_IDS.map((id, index) => [id, index]))

// Rich metadata for every built-in provider (DSH native + DS Bot presets + OAuth plans):
// - `name`: full unambiguous label for configured rows, Hero, and model pickers
// - `tileName`: concise brand name in AddChooser tiles (when subtitle conveys region/plan)
// - `billing`: 'api' | 'token-plan' | 'subscription'
// - `planLabel`: optional subtype for tile subtitle ('token-plan' | 'coding-plan' | 'subscription' | 'team' | 'individual')
// - `region`: 'global' | 'cn' | 'both'
// - `regionDetail`: optional cluster tag ('sgp' | 'ams')
// - `showSub`: whether AddChooser tile shows the region/plan subtitle line
// - `aliases`: extra search terms (brands, Chinese names, legacy IDs)
const meta = (entry) => Object.freeze({
  ...entry,
  ...(Array.isArray(entry.aliases) ? { aliases: Object.freeze([...entry.aliases]) } : {}),
})

export const PROVIDER_DIRECTORY_META = Object.freeze({
  // Subscription plans (OAuth)
  'openai-chatgpt': meta({
    name: 'ChatGPT Plan',
    tileName: 'ChatGPT Plan',
    billing: 'subscription',
    planLabel: 'subscription',
    region: 'global',
    showSub: true,
    aliases: ['chatgpt', 'openai', 'codex', 'gpt-codex', 'openai-codex', 'gpt', 'plus', 'pro', 'plan', '套餐', '订阅'],
  }),
  'xai-plan': meta({
    name: 'SpaceXSI Plan',
    tileName: 'SpaceXSI Plan',
    billing: 'subscription',
    planLabel: 'subscription',
    region: 'global',
    showSub: true,
    aliases: ['xai', 'grok', 'supergrok', 'spacexsi', 'plan', '套餐', '订阅'],
  }),

  // Core global providers & aggregators
  openai: meta({ name: 'OpenAI', billing: 'api', region: 'global', aliases: ['gpt', 'chatgpt', 'o3', 'o4'] }),
  anthropic: meta({ name: 'Anthropic', billing: 'api', region: 'global', aliases: ['claude'] }),
  google: meta({ name: 'Google', billing: 'api', region: 'global', aliases: ['gemini', 'aistudio'] }),
  deepseek: meta({ name: 'DeepSeek API', billing: 'api', region: 'both', aliases: ['deepseek', '深度求索'] }),
  'deepseek-official': meta({ name: 'DeepSeek', billing: 'api', region: 'both', aliases: ['deepseek', '深度求索'] }),
  xai: meta({ name: 'SpaceXSI', tileName: 'SpaceXSI', billing: 'api', region: 'global', showSub: true, aliases: ['xai', 'grok', 'spacexsi'] }),
  openrouter: meta({ name: 'OpenRouter', billing: 'api', region: 'global' }),
  opencode: meta({ name: 'OpenCode Zen', tileName: 'OpenCode Zen', billing: 'api', region: 'global', showSub: true }),
  'opencode-go': meta({ name: 'OpenCode Go', tileName: 'OpenCode Go', billing: 'token-plan', planLabel: 'token-plan', region: 'global', showSub: true, aliases: ['opencode', 'plan', 'token plan'] }),
  modelgo: meta({ name: 'ModelGo', billing: 'api', region: 'both', aliases: ['modelgo', 'model-go'] }),

  // StepFun (阶跃星辰) — Global / CN × API / Token Plan
  stepfun: meta({ name: 'StepFun', tileName: 'StepFun', billing: 'api', region: 'global', dualRegion: true, showSub: true, aliases: ['step', 'stepfun', '阶跃', '阶跃星辰', 'global', '外版', '国际'] }),
  'stepfun-cn': meta({ name: 'StepFun CN', tileName: 'StepFun', billing: 'api', region: 'cn', dualRegion: true, showSub: true, aliases: ['step', 'stepfun', '阶跃', '阶跃星辰', 'cn', '国内'] }),
  'stepfun-plan': meta({ name: 'StepFun Step Plan', tileName: 'StepFun', billing: 'token-plan', planLabel: 'token-plan', region: 'global', dualRegion: true, showSub: true, aliases: ['step', 'stepfun', 'step plan', 'token plan', '阶跃', '阶跃星辰', '套餐', 'global', '外版', '国际'] }),
  'stepfun-plan-cn': meta({ name: 'StepFun Step Plan CN', tileName: 'StepFun', billing: 'token-plan', planLabel: 'token-plan', region: 'cn', dualRegion: true, showSub: true, aliases: ['step', 'stepfun', 'step plan', 'token plan', '阶跃', '阶跃星辰', '套餐', 'cn', '国内'] }),

  // Xiaomi MiMo (小米 MiMo) — API + Token Plan (CN / SGP / AMS)
  xiaomi: meta({ name: 'Xiaomi MiMo', tileName: 'Xiaomi MiMo', billing: 'api', region: 'both', showSub: true, aliases: ['mimo', 'xiaomi', '小米', 'api'] }),
  'xiaomi-token-plan-cn': meta({ name: 'Xiaomi MiMo Token Plan CN', tileName: 'Xiaomi MiMo', billing: 'token-plan', planLabel: 'token-plan', region: 'cn', dualRegion: true, showSub: true, aliases: ['mimo', 'xiaomi', '小米', 'token plan', '套餐', 'cn', '国内'] }),
  'xiaomi-token-plan-sgp': meta({ name: 'Xiaomi MiMo Token Plan SGP', tileName: 'Xiaomi MiMo', billing: 'token-plan', planLabel: 'token-plan', region: 'global', regionDetail: 'sgp', dualRegion: true, showSub: true, aliases: ['mimo', 'xiaomi', '小米', 'token plan', '套餐', 'sgp', 'singapore', 'global', '外版', '国际', '新加坡'] }),
  'xiaomi-token-plan-ams': meta({ name: 'Xiaomi MiMo Token Plan AMS', tileName: 'Xiaomi MiMo', billing: 'token-plan', planLabel: 'token-plan', region: 'global', regionDetail: 'ams', dualRegion: true, showSub: true, aliases: ['mimo', 'xiaomi', '小米', 'token plan', '套餐', 'ams', 'europe', 'eu', 'global', '外版', '国际', '欧洲'] }),

  // MiniMax — Global / CN × API / Token Plan
  minimax: meta({ name: 'MiniMax', tileName: 'MiniMax', billing: 'api', region: 'global', dualRegion: true, showSub: true, aliases: ['minimax', 'global', '外版', '国际'] }),
  'minimax-cn': meta({ name: 'MiniMax CN', tileName: 'MiniMax', billing: 'api', region: 'cn', dualRegion: true, showSub: true, aliases: ['minimax', 'cn', '国内'] }),
  'minimax-token-plan': meta({ name: 'MiniMax Token Plan', tileName: 'MiniMax', billing: 'token-plan', planLabel: 'token-plan', region: 'global', dualRegion: true, showSub: true, aliases: ['minimax', 'm plan', 'coding plan', 'token plan', '套餐', 'global', '外版', '国际'] }),
  'minimax-token-plan-cn': meta({ name: 'MiniMax Token Plan CN', tileName: 'MiniMax', billing: 'token-plan', planLabel: 'token-plan', region: 'cn', dualRegion: true, showSub: true, aliases: ['minimax', 'm plan', 'coding plan', 'token plan', '套餐', 'cn', '国内'] }),

  // Moonshot AI / Kimi — Global / CN × API / Kimi Code
  moonshotai: meta({ name: 'Moonshot (Kimi)', tileName: 'Moonshot (Kimi)', billing: 'api', region: 'global', dualRegion: true, showSub: true, aliases: ['kimi', 'moonshot', '月之暗面', 'global', '外版', '国际'] }),
  'moonshotai-cn': meta({ name: 'Moonshot (Kimi) CN', tileName: 'Moonshot (Kimi)', billing: 'api', region: 'cn', dualRegion: true, showSub: true, aliases: ['kimi', 'moonshot', '月之暗面', 'cn', '国内'] }),
  'kimi-coding-global': meta({ name: 'Kimi Code', tileName: 'Kimi Code', billing: 'token-plan', planLabel: 'token-plan', region: 'global', dualRegion: true, showSub: true, aliases: ['kimi', 'moonshot', 'kimi code', 'coding plan', 'token plan', '月之暗面', '套餐', 'global', '外版', '国际'] }),
  'kimi-coding': meta({ name: 'Kimi Code CN', tileName: 'Kimi Code', billing: 'token-plan', planLabel: 'token-plan', region: 'cn', dualRegion: true, showSub: true, aliases: ['kimi', 'moonshot', 'kimi code', 'coding plan', 'token plan', '月之暗面', '套餐', 'cn', '国内'] }),

  // Z.AI / Zhipu GLM — Global / CN × API / Coding Plan
  'zai-api': meta({ name: 'Z.AI', tileName: 'Z.AI (GLM)', billing: 'api', region: 'global', dualRegion: true, showSub: true, aliases: ['zhipu', 'glm', 'zai', '智谱', 'global', '外版', '国际'] }),
  'zai-api-cn': meta({ name: 'Zhipu (GLM) CN', tileName: 'Zhipu (GLM)', billing: 'api', region: 'cn', dualRegion: true, showSub: true, aliases: ['zhipu', 'bigmodel', 'glm', 'zai', '智谱', 'cn', '国内'] }),
  zai: meta({ name: 'Z.AI Coding Plan', tileName: 'Z.AI (GLM)', billing: 'token-plan', planLabel: 'coding-plan', region: 'global', dualRegion: true, showSub: true, aliases: ['zhipu', 'glm', 'zai', 'coding plan', 'token plan', '智谱', '套餐', 'global', '外版', '国际'] }),
  'zai-coding-cn': meta({ name: 'Zhipu Coding Plan CN', tileName: 'Zhipu (GLM)', billing: 'token-plan', planLabel: 'coding-plan', region: 'cn', dualRegion: true, showSub: true, aliases: ['zhipu', 'bigmodel', 'glm', 'zai', 'coding plan', 'token plan', '智谱', '套餐', 'cn', '国内'] }),

  // Qwen / DashScope (通义千问 / 百炼) — Global / CN × API / Token Plan
  qwen: meta({ name: 'Qwen (DashScope)', tileName: 'Qwen (DashScope)', billing: 'api', region: 'global', dualRegion: true, showSub: true, aliases: ['qwen', 'dashscope', 'alibaba', 'aliyun', 'bailian', '通义', '千问', '百炼', '阿里云', 'global', '外版', '国际'] }),
  'qwen-cn': meta({ name: 'Qwen (DashScope) CN', tileName: 'Qwen (DashScope)', billing: 'api', region: 'cn', dualRegion: true, showSub: true, aliases: ['qwen', 'dashscope', 'alibaba', 'aliyun', 'bailian', '通义', '千问', '百炼', '阿里云', 'cn', '国内'] }),
  'qwen-token-plan': meta({ name: 'Qwen Token Plan Team', tileName: 'Qwen Token Plan', billing: 'token-plan', planLabel: 'team', region: 'global', dualRegion: true, showSub: true, aliases: ['qwen', 'dashscope', 'bailian', 'token plan', '通义', '千问', '百炼', '套餐', 'global', '外版', '国际'] }),
  'qwen-token-plan-cn': meta({ name: 'Qwen Token Plan Team CN', tileName: 'Qwen Token Plan', billing: 'token-plan', planLabel: 'team', region: 'cn', dualRegion: true, showSub: true, aliases: ['qwen', 'dashscope', 'bailian', 'token plan', '通义', '千问', '百炼', '套餐', 'cn', '国内'] }),
  'qwen-token-plan-individual': meta({ name: 'Qwen Token Plan Individual', tileName: 'Qwen Token Plan', billing: 'token-plan', planLabel: 'individual', region: 'global', dualRegion: true, showSub: true, aliases: ['qwen', 'dashscope', 'bailian', 'token plan', '通义', '千问', '百炼', '套餐', 'global', '外版', '国际'] }),
  'qwen-token-plan-individual-cn': meta({ name: 'Qwen Token Plan Individual CN', tileName: 'Qwen Token Plan', billing: 'token-plan', planLabel: 'individual', region: 'cn', dualRegion: true, showSub: true, aliases: ['qwen', 'dashscope', 'bailian', 'token plan', '通义', '千问', '百炼', '套餐', 'cn', '国内'] }),

  // Volcengine Ark / BytePlus ModelArk (火山方舟 / 豆包) — Global / CN × API / Coding Plan
  'volcengine-cn': meta({ name: 'Volcengine Ark CN', tileName: 'Volcengine Ark', billing: 'api', region: 'cn', dualRegion: true, showSub: true, aliases: ['volcengine', 'ark', 'doubao', 'seed', '火山', '火山方舟', '豆包', '字节', 'cn', '国内'] }),
  'volcengine-coding-cn': meta({ name: 'Volcengine Ark Coding Plan CN', tileName: 'Volcengine Ark', billing: 'token-plan', planLabel: 'coding-plan', region: 'cn', dualRegion: true, showSub: true, aliases: ['volcengine', 'ark', 'doubao', 'seed', 'coding plan', 'token plan', '火山', '火山方舟', '豆包', '套餐', 'cn', '国内'] }),
  byteplus: meta({ name: 'BytePlus ModelArk', tileName: 'BytePlus ModelArk', billing: 'api', region: 'global', dualRegion: true, showSub: true, aliases: ['byteplus', 'modelark', 'volcengine', 'doubao', 'seed', '字节', '豆包', 'global', '外版', '国际'] }),
  'byteplus-coding': meta({ name: 'BytePlus ModelArk Coding Plan', tileName: 'BytePlus ModelArk', billing: 'token-plan', planLabel: 'coding-plan', region: 'global', dualRegion: true, showSub: true, aliases: ['byteplus', 'modelark', 'volcengine', 'doubao', 'seed', 'coding plan', 'token plan', '字节', '豆包', '套餐', 'global', '外版', '国际'] }),

  // SiliconFlow (硅基流动) — Global / CN
  siliconflow: meta({ name: 'SiliconFlow', tileName: 'SiliconFlow', billing: 'api', region: 'global', dualRegion: true, showSub: true, aliases: ['siliconflow', '硅基', '硅基流动', 'global', '外版', '国际'] }),
  'siliconflow-cn': meta({ name: 'SiliconFlow CN', tileName: 'SiliconFlow', billing: 'api', region: 'cn', dualRegion: true, showSub: true, aliases: ['siliconflow', '硅基', '硅基流动', 'cn', '国内'] }),

  // Additional DSH catalog providers
  'ant-ling': meta({ name: 'Ant Ling', tileName: 'Ant Ling', billing: 'api', region: 'cn', showSub: true, aliases: ['ant', 'ling', 'ring', '蚂蚁', '百灵', 'cn', '国内'] }),
  'amazon-bedrock': meta({ name: 'Amazon Bedrock', billing: 'api', region: 'global', aliases: ['aws', 'bedrock'] }),
  azure: meta({ name: 'Azure OpenAI', billing: 'api', region: 'global', aliases: ['azure', 'microsoft'] }),
  baseten: meta({ name: 'Baseten', billing: 'api', region: 'global' }),
  cerebras: meta({ name: 'Cerebras', billing: 'api', region: 'global' }),
  'cloudflare-ai-gateway': meta({ name: 'Cloudflare AI Gateway', billing: 'api', region: 'global', aliases: ['cloudflare'] }),
  'cloudflare-workers-ai': meta({ name: 'Cloudflare Workers AI', billing: 'api', region: 'global', aliases: ['cloudflare'] }),
  fireworks: meta({ name: 'Fireworks AI', billing: 'api', region: 'global', aliases: ['fireworks'] }),
  'github-copilot': meta({ name: 'GitHub Copilot', tileName: 'GitHub Copilot', billing: 'subscription', planLabel: 'subscription', region: 'global', showSub: true, aliases: ['github', 'copilot'] }),
  'google-vertex': meta({ name: 'Google Vertex AI', billing: 'api', region: 'global', aliases: ['google', 'vertex', 'gcp'] }),
  groq: meta({ name: 'Groq', billing: 'api', region: 'global' }),
  huggingface: meta({ name: 'Hugging Face', billing: 'api', region: 'global', aliases: ['hf', 'huggingface'] }),
  meta: meta({ name: 'Meta', billing: 'api', region: 'global', aliases: ['llama'] }),
  mistral: meta({ name: 'Mistral', billing: 'api', region: 'global' }),
  nvidia: meta({ name: 'NVIDIA', billing: 'api', region: 'global', aliases: ['nim'] }),
  radius: meta({ name: 'Radius', billing: 'api', region: 'global' }),
  together: meta({ name: 'Together AI', billing: 'api', region: 'global', aliases: ['together'] }),
  typesafe: meta({ name: 'TypeSafe', billing: 'api', region: 'global' }),
  'vercel-ai-gateway': meta({ name: 'Vercel AI Gateway', billing: 'api', region: 'global', aliases: ['vercel'] }),
})

export const PROVIDER_KEY_URLS = Object.freeze({
  'deepseek-official': 'https://platform.deepseek.com/api_keys',
  deepseek: 'https://platform.deepseek.com/api_keys',
  openai: 'https://platform.openai.com/api-keys',
  anthropic: 'https://console.anthropic.com/settings/keys',
  google: 'https://aistudio.google.com/apikey',
  xai: 'https://console.x.ai',
  openrouter: 'https://openrouter.ai/keys',
  opencode: 'https://opencode.ai/console',
  'opencode-go': 'https://opencode.ai/console',
  modelgo: BUILTIN_PROVIDER_PRESETS.modelgo.keyUrl,
  stepfun: BUILTIN_PROVIDER_PRESETS.stepfun.keyUrl,
  'stepfun-cn': BUILTIN_PROVIDER_PRESETS['stepfun-cn'].keyUrl,
  'stepfun-plan': BUILTIN_PROVIDER_PRESETS['stepfun-plan'].keyUrl,
  'stepfun-plan-cn': BUILTIN_PROVIDER_PRESETS['stepfun-plan-cn'].keyUrl,
  xiaomi: 'https://platform.xiaomimimo.com',
  'xiaomi-token-plan-cn': 'https://platform.xiaomimimo.com',
  'xiaomi-token-plan-sgp': 'https://platform.xiaomimimo.com',
  'xiaomi-token-plan-ams': 'https://platform.xiaomimimo.com',
  minimax: 'https://platform.minimax.io/user-center/basic-information/interface-key',
  'minimax-cn': 'https://platform.minimaxi.com/user-center/basic-information/interface-key',
  'minimax-token-plan': BUILTIN_PROVIDER_PRESETS['minimax-token-plan'].keyUrl,
  'minimax-token-plan-cn': BUILTIN_PROVIDER_PRESETS['minimax-token-plan-cn'].keyUrl,
  moonshotai: 'https://platform.moonshot.ai/console/api-keys',
  'moonshotai-cn': 'https://platform.moonshot.cn/console/api-keys',
  'kimi-coding': 'https://www.kimi.com/code/console',
  'kimi-coding-global': BUILTIN_PROVIDER_PRESETS['kimi-coding-global'].keyUrl,
  zai: 'https://z.ai/manage-apikey/apikey-list',
  'zai-coding-cn': 'https://open.bigmodel.cn/usercenter/proj-mgmt/apikeys',
  'zai-api': BUILTIN_PROVIDER_PRESETS['zai-api'].keyUrl,
  'zai-api-cn': BUILTIN_PROVIDER_PRESETS['zai-api-cn'].keyUrl,
  qwen: BUILTIN_PROVIDER_PRESETS.qwen.keyUrl,
  'qwen-cn': BUILTIN_PROVIDER_PRESETS['qwen-cn'].keyUrl,
  'qwen-token-plan': 'https://modelstudio.console.alibabacloud.com/?tab=model#/api-key',
  'qwen-token-plan-cn': 'https://bailian.console.aliyun.com/?tab=model#/api-key',
  'qwen-token-plan-individual': 'https://modelstudio.console.alibabacloud.com/?tab=model#/api-key',
  'qwen-token-plan-individual-cn': 'https://bailian.console.aliyun.com/?tab=model#/api-key',
  'volcengine-cn': BUILTIN_PROVIDER_PRESETS['volcengine-cn'].keyUrl,
  'volcengine-coding-cn': BUILTIN_PROVIDER_PRESETS['volcengine-coding-cn'].keyUrl,
  byteplus: BUILTIN_PROVIDER_PRESETS.byteplus.keyUrl,
  'byteplus-coding': BUILTIN_PROVIDER_PRESETS['byteplus-coding'].keyUrl,
  siliconflow: BUILTIN_PROVIDER_PRESETS.siliconflow.keyUrl,
  'siliconflow-cn': BUILTIN_PROVIDER_PRESETS['siliconflow-cn'].keyUrl,
})

const LEGACY_PLAN_NAMES = Object.freeze({
  'openai-chatgpt': 'ChatGPT (plan)',
  'xai-plan': 'xAI (plan)',
})

// Display names older releases stored on routes before the provider was rebranded.
// A stored name that only restates the old brand (or the provider id itself) migrates
// to the directory's current name instead of surfacing the retired one.
const LEGACY_BRAND_MATCHERS = Object.freeze({
  'xai-plan': /^xai(?:[\s-]+plan|\s*\(plan\))?$/i,
  xai: /^xai$/i,
})

export function presetOf(provider) {
  if (typeof provider !== 'string' || !Object.hasOwn(BUILTIN_PROVIDER_PRESETS, provider)) return undefined
  return BUILTIN_PROVIDER_PRESETS[provider]
}

export function builtinPresets() {
  return Object.values(BUILTIN_PROVIDER_PRESETS)
}

export function isHiddenAddableProvider(provider) {
  return typeof provider === 'string' && HIDDEN_ADDABLE_PROVIDERS.has(provider)
}

export function directoryMetaOf(provider) {
  if (typeof provider !== 'string' || !Object.hasOwn(PROVIDER_DIRECTORY_META, provider)) return undefined
  return PROVIDER_DIRECTORY_META[provider]
}

export function displayNameOf(provider, fallback) {
  const dir = directoryMetaOf(provider)
  if (typeof fallback === 'string' && fallback !== '' && fallback !== provider) {
    if (dir) {
      const trimmed = fallback.trim()
      if (LEGACY_PLAN_NAMES[provider] === fallback || LEGACY_PLAN_NAMES[provider] === trimmed) return dir.name
      if (LEGACY_BRAND_MATCHERS[provider]?.test(trimmed) === true) return dir.name
    }
    return fallback
  }
  return dir?.name ?? (typeof fallback === 'string' && fallback !== '' ? fallback : provider)
}

export function popularRankOf(provider) {
  return POPULAR_RANK.has(provider) ? POPULAR_RANK.get(provider) : undefined
}

export function presetBaseURL(preset, api) {
  if (!preset) return undefined
  if (typeof api === 'string' && preset.baseURLs && Object.hasOwn(preset.baseURLs, api)) {
    return preset.baseURLs[api]
  }
  return preset.baseURL
}

export function presetCompat(preset, api) {
  if (!preset || typeof api !== 'string' || !preset.compat || !Object.hasOwn(preset.compat, api)) return undefined
  return preset.compat[api]
}

export function presetModelCompat(model, api) {
  if (!model || typeof api !== 'string' || !model.compatByApi || !Object.hasOwn(model.compatByApi, api)) return undefined
  return model.compatByApi[api]
}

// Reconcile a model's compat switches when projecting or switching a preset's protocol.
// Drops starter-managed switches that belong to another protocol (which dsh-llm-pi-ai would
// strictly reject), preserves any unrelated user overrides, and applies the target protocol's
// official starter compat switches when `official` is true.
export function reconcileStarterCompat(existingCompat, starter, api, { official = true } = {}) {
  const managedKeys = new Set()
  if (starter?.compatByApi && typeof starter.compatByApi === 'object') {
    for (const switches of Object.values(starter.compatByApi)) {
      for (const key of Object.keys(switches)) managedKeys.add(key)
    }
  }
  const target = official ? presetModelCompat(starter, api) : undefined
  const out = {}
  if (target) Object.assign(out, target)
  if (existingCompat && typeof existingCompat === 'object' && !Array.isArray(existingCompat)) {
    for (const [key, value] of Object.entries(existingCompat)) {
      if (managedKeys.has(key) && (!target || !Object.hasOwn(target, key))) continue
      out[key] = value
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

export function isOfficialPresetEndpoint(preset, baseURL) {
  if (!preset) return false
  if (typeof baseURL !== 'string' || baseURL.trim() === '') return false
  let parsed
  try {
    parsed = new URL(baseURL.trim())
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:') return false
  const hosts = Array.isArray(preset.officialHosts) ? preset.officialHosts : []
  return hosts.includes(parsed.hostname.toLowerCase())
}

export function isOfficialPresetRoute(provider, { declared = false, baseURL } = {}) {
  const preset = presetOf(provider)
  if (!preset) return false
  if (!declared) return true
  return isOfficialPresetEndpoint(preset, baseURL)
}

export function providerMeta(provider, { declared = false, baseURL } = {}) {
  const preset = presetOf(provider)
  const officialPreset = preset ? isOfficialPresetRoute(provider, { declared, baseURL }) : false
  const dir = preset && !officialPreset ? undefined : directoryMetaOf(provider)
  const rawKeyUrl = typeof provider === 'string' && Object.hasOwn(PROVIDER_KEY_URLS, provider) ? PROVIDER_KEY_URLS[provider] : undefined
  const keyUrl = preset && !officialPreset ? undefined : rawKeyUrl
  const popular = preset && !officialPreset ? undefined : popularRankOf(provider)
  return {
    ...(dir?.tileName ? { tileName: dir.tileName } : {}),
    ...(dir?.billing ? { billing: dir.billing } : {}),
    ...(dir?.planLabel ? { planLabel: dir.planLabel } : {}),
    ...(dir?.region ? { region: dir.region } : {}),
    ...(dir?.regionDetail ? { regionDetail: dir.regionDetail } : {}),
    ...(dir?.dualRegion ? { dualRegion: true } : {}),
    ...(dir?.showSub ? { showSub: true } : {}),
    ...(dir?.aliases ? { aliases: [...dir.aliases] } : {}),
    ...(keyUrl ? { keyUrl } : {}),
    ...(officialPreset && preset.sponsored ? { sponsored: true } : {}),
    ...(popular !== undefined ? { popular } : {}),
  }
}
