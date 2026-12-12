import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PROVIDER_LOGO_IDS, matchProviderId, providerLogoSpec, providerSvgXml } from '../src/client/provider-logo-data.js'
import { PROVIDER_LOGO_CSS, ProviderLogo } from '../src/client/provider-logos.js'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

function collectNodes(node, pred, out = []) {
  if (Array.isArray(node)) {
    for (const child of node) collectNodes(child, pred, out)
    return out
  }
  if (!node || typeof node !== 'object') return out
  if (pred(node)) out.push(node)
  collectNodes(node.children ?? node.props?.children ?? [], pred, out)
  return out
}

test('every registered provider logo resolves to a valid SVG or data-URI image spec', () => {
  assert.ok(PROVIDER_LOGO_IDS.length >= 35, `expected rich official catalog, got ${PROVIDER_LOGO_IDS.length}`)
  for (const id of PROVIDER_LOGO_IDS) {
    const spec = providerLogoSpec(id)
    assert.ok(spec, `missing spec for ${id}`)
    if (spec.kind === 'svg') {
      assert.ok(typeof spec.viewBox === 'string' && spec.viewBox.length > 0, `bad viewBox for ${id}`)
      assert.ok(Array.isArray(spec.nodes) && spec.nodes.length > 0, `empty svg nodes for ${id}`)
      const xml = providerSvgXml(id, { ink: '#fafafa', prefix: 'p1-' })
      assert.ok(xml && xml.startsWith('<svg ') && xml.endsWith('</svg>'), `invalid xml for ${id}`)
      assert.equal(xml.includes('currentColor'), false, `currentColor should resolve to ink in ${id}`)
    } else if (spec.kind === 'image') {
      assert.match(spec.src, /^data:image\/png;base64,/, `expected png data URI for ${id}`)
      if (spec.darkSrc !== undefined) {
        assert.match(spec.darkSrc, /^data:image\/png;base64,/, `expected dark png data URI for ${id}`)
      }
    } else {
      assert.fail(`unexpected spec kind ${spec.kind} for ${id}`)
    }
  }
  // Prototype properties must never resolve as logo specs.
  assert.equal(providerLogoSpec('toString'), null)
  assert.equal(providerLogoSpec('constructor'), null)
  assert.equal(providerLogoSpec('__proto__'), null)
})

test('matchProviderId distinguishes provider-first (Providers page) vs model-first (Usage page)', () => {
  // Provider-first (default): aggregators/gateways/runtimes keep their own provider mark.
  assert.equal(matchProviderId({ provider: 'openrouter', model: 'anthropic/claude-sonnet-4-5' }), 'openrouter')
  assert.equal(matchProviderId({ provider: 'modelgo', model: 'anthropic/claude-sonnet-4-5' }), 'modelgo')
  assert.equal(matchProviderId({ provider: 'volcengine', model: 'doubao-seed-1.6' }), 'volcengine')
  assert.equal(matchProviderId({ provider: 'siliconflow', model: 'deepseek-ai/DeepSeek-R1' }), 'siliconflow')
  assert.equal(matchProviderId({ provider: 'ollama', model: 'llama-3.3' }), 'ollama')
  assert.equal(matchProviderId({ providerName: 'Azure OpenAI', model: 'gpt-5' }), 'azure')
  assert.equal(matchProviderId({ provider: 'github-copilot', model: 'gpt-5' }), 'github')
  assert.equal(matchProviderId({ provider: 'local-devin-cli', model: 'default' }), 'devin')
  assert.equal(matchProviderId({ provider: 'local-antigravity', model: 'default' }), 'antigravity')
  assert.equal(matchProviderId({ provider: 'local-cursor-cli', model: 'default' }), 'cursor')
  assert.equal(matchProviderId({ provider: 'local-opencode', model: 'default' }), 'opencode')
  assert.equal(matchProviderId({ provider: 'local-cline', model: 'default' }), 'cline')
  assert.equal(matchProviderId({ provider: 'xiaomi-token-plan-cn' }), 'xiaomi')
  assert.equal(matchProviderId({ provider: 'zai-coding-cn' }), 'zhipu')
  assert.equal(matchProviderId({ provider: 'cerebras' }), 'cerebras')
  assert.equal(matchProviderId({ provider: 'lm-studio' }), 'lmstudio')
  assert.equal(matchProviderId({ provider: 'cloudflare-ai-gateway' }), 'cloudflare')
  assert.equal(matchProviderId({ provider: 'vercel-ai-gateway' }), 'vercel')
  assert.equal(matchProviderId({ provider: 'modelgo' }), 'modelgo')
  assert.equal(matchProviderId({ provider: 'openai-chatgpt', providerName: 'ChatGPT Plan' }), 'openai')
  assert.equal(matchProviderId({ provider: 'xai-plan', providerName: 'xAI Plan' }), 'xai')
  assert.equal(matchProviderId({ provider: 'xai-plan', providerName: 'SpaceXSI Plan' }), 'xai')
  assert.equal(matchProviderId({ provider: 'xai', providerName: 'SpaceXSI' }), 'xai')
  assert.equal(matchProviderId({ provider: 'stepfun' }), 'stepfun')
  assert.equal(matchProviderId({ provider: 'stepfun-cn' }), 'stepfun')
  assert.equal(matchProviderId({ provider: 'stepfun-plan' }), 'stepfun')
  assert.equal(matchProviderId({ provider: 'stepfun-plan-cn' }), 'stepfun')
  assert.equal(matchProviderId({ provider: 'minimax-token-plan' }), 'minimax')
  assert.equal(matchProviderId({ provider: 'minimax-token-plan-cn' }), 'minimax')
  assert.equal(matchProviderId({ provider: 'zai-api' }), 'zhipu')
  assert.equal(matchProviderId({ provider: 'zai-api-cn' }), 'zhipu')
  assert.equal(matchProviderId({ provider: 'kimi-coding-global' }), 'kimi')
  assert.equal(matchProviderId({ provider: 'qwen' }), 'qwen')
  assert.equal(matchProviderId({ provider: 'qwen-cn' }), 'qwen')
  assert.equal(matchProviderId({ provider: 'volcengine-cn' }), 'volcengine')
  assert.equal(matchProviderId({ provider: 'volcengine-coding-cn' }), 'volcengine')
  assert.equal(matchProviderId({ provider: 'byteplus' }), 'volcengine')
  assert.equal(matchProviderId({ provider: 'byteplus-coding' }), 'volcengine')
  assert.equal(matchProviderId({ provider: 'siliconflow' }), 'siliconflow')
  assert.equal(matchProviderId({ provider: 'siliconflow-cn' }), 'siliconflow')

  // Model-first (Usage): models behind aggregators/local agents get the model family's mark;
  // generic model names fall back to the provider/local-agent mark.
  assert.equal(matchProviderId({ provider: 'openrouter', model: 'anthropic/claude-sonnet-4-5', prefer: 'model' }), 'anthropic')
  assert.equal(matchProviderId({ provider: 'modelgo', model: 'anthropic/claude-sonnet-4-5', prefer: 'model' }), 'anthropic')
  assert.equal(matchProviderId({ provider: 'modelgo', model: 'custom-gateway-alias', prefer: 'model' }), 'modelgo')
  assert.equal(matchProviderId({ provider: 'volcengine', model: 'doubao-seed-1.6', prefer: 'model' }), 'doubao')
  assert.equal(matchProviderId({ provider: 'volcengine', model: 'seed-1.5-thinking', prefer: 'model' }), 'seed')
  assert.equal(matchProviderId({ provider: 'volcengine', model: 'ep-custom-123', prefer: 'model' }), 'volcengine')
  assert.equal(matchProviderId({ provider: 'siliconflow', model: 'deepseek-ai/DeepSeek-R1', prefer: 'model' }), 'deepseek')
  assert.equal(matchProviderId({ provider: 'ollama', model: 'llama-3.3', prefer: 'model' }), 'meta')
  assert.equal(matchProviderId({ providerName: 'Azure OpenAI', model: 'gpt-5', prefer: 'model' }), 'openai')
  assert.equal(matchProviderId({ provider: 'local-devin-cli', model: 'swe-2.1-max', prefer: 'model' }), 'devin')
  assert.equal(matchProviderId({ provider: 'local-devin-cli', model: 'claude-opus-4-6', prefer: 'model' }), 'anthropic')
  assert.equal(matchProviderId({ provider: 'local-devin-cli', model: 'default', prefer: 'model' }), 'devin')
  assert.equal(matchProviderId({ provider: 'local-antigravity', model: 'gemini-4-neon', prefer: 'model' }), 'google')
  assert.equal(matchProviderId({ provider: 'local-antigravity', model: 'default', prefer: 'model' }), 'antigravity')
  assert.equal(matchProviderId({ provider: 'local-cursor-cli', model: 'composer-1', prefer: 'model' }), 'cursor')
  assert.equal(matchProviderId({ provider: 'custom', model: 'hunyuan-turbos', prefer: 'model' }), 'hunyuan')
  assert.equal(matchProviderId({ provider: 'custom', model: 'step-3.5-flash', prefer: 'model' }), 'stepfun')
  assert.equal(matchProviderId({ provider: 'custom', model: 'mimo-v2-flash', prefer: 'model' }), 'xiaomi')
  assert.equal(matchProviderId({ provider: 'custom', model: 'yi-lightning', prefer: 'model' }), 'yi')
  // Custom API relays with unhyphenated versioned model ids.
  assert.equal(matchProviderId({ provider: 'my-relay', model: 'qwen3-coder', prefer: 'model' }), 'qwen')
  assert.equal(matchProviderId({ provider: 'my-relay', model: 'qwen2.5-72b-instruct', prefer: 'model' }), 'qwen')
  assert.equal(matchProviderId({ provider: 'my-relay', model: 'qwq-32b', prefer: 'model' }), 'qwen')
  assert.equal(matchProviderId({ provider: 'my-relay', model: 'llama3.3-70b', prefer: 'model' }), 'meta')
  assert.equal(matchProviderId({ provider: 'my-relay', model: 'claude3.5-sonnet', prefer: 'model' }), 'anthropic')
  assert.equal(matchProviderId({ provider: 'my-relay', model: 'opus-4.6', prefer: 'model' }), 'anthropic')
  assert.equal(matchProviderId({ provider: 'my-relay', model: 'gemini2.5-pro', prefer: 'model' }), 'google')
  assert.equal(matchProviderId({ provider: 'my-relay', model: 'x-ai/grok3', prefer: 'model' }), 'xai')
  assert.equal(matchProviderId({ provider: 'my-relay', model: 'glm4.5-flash', prefer: 'model' }), 'zhipu')
  assert.equal(matchProviderId({ provider: 'my-relay', model: 'yi-34b-chat', prefer: 'model' }), 'yi')
  assert.equal(matchProviderId({ provider: 'my-relay', model: 'o3', name: 'o3 high', prefer: 'model' }), 'openai')
  assert.equal(matchProviderId({ provider: 'my-relay', model: 'command-r7b-12-2024', prefer: 'model' }), 'cohere')
  assert.equal(matchProviderId({ provider: 'my-relay', model: 'kimi_k2', prefer: 'model' }), 'kimi')
  assert.equal(matchProviderId({ provider: 'my-relay', model: 'llama_3_70b', prefer: 'model' }), 'meta')
  assert.equal(matchProviderId({ provider: 'my-relay', model: 'metadata-v1', prefer: 'model' }), null)
  assert.equal(matchProviderId({ provider: 'my-local-lab', model: 'tiny-custom-7b', prefer: 'model' }), null)
})

test('ProviderLogo renders unique gradient/clip ids across mounts and dark-mode inversion class', () => {
  const mm1 = ProviderLogo({ provider: 'minimax', size: 20 })
  const mm2 = ProviderLogo({ provider: 'minimax', size: 20 })
  assert.equal(mm1.type, 'svg')
  assert.equal(mm2.type, 'svg')
  const grad1 = collectNodes(mm1, n => n.type === 'linearGradient')[0]
  const grad2 = collectNodes(mm2, n => n.type === 'linearGradient')[0]
  assert.ok(grad1?.props?.id && grad2?.props?.id)
  assert.notEqual(grad1.props.id, grad2.props.id)

  const ollama = ProviderLogo({ provider: 'ollama', size: 20 })
  assert.equal(ollama.type, 'img')
  assert.match(ollama.props.className, /bt-pv-invert-dark/)
  assert.match(PROVIDER_LOGO_CSS, /body\[data-ds-dark-theme\] \.bt-pv-invert-dark\{filter:invert\(1\)\}/)

  const cerebras = ProviderLogo({ provider: 'cerebras', size: 20 })
  assert.equal(cerebras.type, 'span')
  const cerebrasImgs = collectNodes(cerebras, n => n.type === 'img')
  assert.equal(cerebrasImgs.length, 2)
  assert.match(cerebrasImgs[0].props.className, /bt-pv-only-light/)
  assert.match(cerebrasImgs[1].props.className, /bt-pv-only-dark/)

  const groq = ProviderLogo({ provider: 'groq', size: 20 })
  assert.equal(groq.type, 'svg')
  assert.equal(collectNodes(groq, n => n.type === 'path').length, 1)

  const mg1 = ProviderLogo({ provider: 'modelgo', size: 20 })
  const mg2 = ProviderLogo({ provider: 'modelgo', size: 20 })
  assert.equal(mg1.type, 'svg')
  assert.equal(mg2.type, 'svg')
  const mgGrad1 = collectNodes(mg1, n => n.type === 'linearGradient')[0]
  const mgGrad2 = collectNodes(mg2, n => n.type === 'linearGradient')[0]
  assert.ok(mgGrad1?.props?.id && mgGrad2?.props?.id)
  assert.notEqual(mgGrad1.props.id, mgGrad2.props.id)

  const gemini = ProviderLogo({ provider: 'google', size: 20 })
  assert.equal(gemini.type, 'img')
  assert.doesNotMatch(gemini.props.className, /bt-pv-invert-dark/)
})

test('UsagePage renders model-family logos on neutral tiles and preserves monogram fallback', async (t) => {
  const before = { cancelAnimationFrame: globalThis.cancelAnimationFrame }
  globalThis.cancelAnimationFrame = () => {}
  t.after(() => Object.assign(globalThis, before))

  const code = await loadClientBundle("export { UsagePage } from './src/client/usage-page.js'")
  const harness = makeStatefulReact()
  t.after(() => harness.unmount())
  const mod = { exports: {} }
  const ReactShim = { ...harness.React, startTransition: fn => fn() }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (id === 'react-dom' ? { createPortal: el => el } : ReactShim))

  const view = {
    now: '2026-11-29 12',
    scanning: false,
    owners: [{ key: 'b1', kind: 'bot', id: 'b1', name: 'Helper' }],
    models: [
      { key: 'openrouter/anthropic/claude-sonnet-4-5', provider: 'openrouter', providerName: 'OpenRouter', model: 'anthropic/claude-sonnet-4-5', name: 'Claude Sonnet 4.5' },
      { key: 'local-devin-cli/default', provider: 'local-devin-cli', providerName: 'Devin', model: 'default', name: 'default' },
      { key: 'my-lab/tiny-7b', provider: 'my-lab', providerName: 'My Lab', model: 'tiny-7b', name: 'Tiny 7B' },
    ],
    kinds: ['chat'],
    rows: [
      ['2026-11-29 10', 0, 0, 0, 5000, 0, 0, 1000, 2],
      ['2026-11-29 11', 0, 1, 0, 3000, 0, 0, 800, 1],
      ['2026-11-29 11', 0, 2, 0, 1000, 0, 0, 200, 1],
    ],
  }
  // Serialize overlapping edits + Reset and flush debounced custom hex on unmount.
  const inflight = []
  const savedCalls = []
  const actions = {
    usage: async () => view,
    openSettings: () => {},
    setPrefs: (patch) => {
      savedCalls.push(patch)
      return new Promise(resolve => inflight.push(() => resolve(patch)))
    },
  }
  let roster = { byId: { b1: { id: 'b1', name: 'Helper', color: 'deepseek' } }, roomsById: {}, prefs: {} }

  const draw = () => harness.render(harness.React.createElement(mod.exports.UsagePage, { roster, actions }))
  draw()
  await new Promise(resolve => setTimeout(resolve, 0))
  let tree = draw()

  const badges = collectNodes(tree, n => n.props?.className === 'bt-us-model')
  assert.equal(badges.length, 3)

  // OpenRouter + Claude -> matched by model family ('anthropic'), neutral tile (not rank paint).
  assert.equal(badges[0].props['data-provider'], 'anthropic')
  assert.equal(badges[0].props.style.background, 'var(--bt-hover)')

  // Local Devin + generic 'default' -> fell back to provider ('devin'), rendered as adaptive vector <svg>.
  assert.equal(badges[1].props['data-provider'], 'devin')
  assert.equal(collectNodes(badges[1], n => n.type === 'svg').length, 1)

  // Unknown custom lab/model -> no data-provider, tinted monogram fallback.
  assert.equal(badges[2].props['data-provider'], undefined)
  assert.match(badges[2].props.style.background, /color-mix/)

  // Palette button on Models card opens per-model swatches and serializes saves.
  const paletteBtn = collectNodes(tree, n => n.type === 'button' && n.props?.className === 'bt-us-card-btn')[0]
  assert.ok(paletteBtn, 'expected palette toggle button in Models card header')
  paletteBtn.props.onClick()
  tree = draw()

  const swatchGroups = collectNodes(tree, n => n.props?.className === 'bt-us-swatches')
  assert.equal(swatchGroups.length, 3, 'expected inline swatch strip for each model row')
  const roseSwatch = collectNodes(swatchGroups[0], n => n.type === 'button' && n.props?.style?.background === 'var(--bt-ink-rose)')[0]
  assert.ok(roseSwatch)
  roseSwatch.props.onClick()
  tree = draw()

  // First save is in flight; clicking Reset queues behind it instead of racing.
  assert.equal(savedCalls.length, 1)
  assert.deepEqual(savedCalls[0], {
    usageModelColors: { 'openrouter/anthropic/claude-sonnet-4-5': 'rose' },
  })
  const resetBtn = collectNodes(tree, n => n.type === 'button' && n.props?.className === 'bt-us-card-reset')[0]
  assert.ok(resetBtn, 'expected Reset button once a custom model color is chosen')
  resetBtn.props.onClick()
  assert.equal(savedCalls.length, 1, 'Reset waits for in-flight save before sending')

  // Unrelated roster refresh while in-flight must not wipe pending Reset or cause duplicate sends.
  roster = { ...roster, prefs: { usageModelColors: { 'openrouter/anthropic/claude-sonnet-4-5': 'rose' } } }
  tree = draw()
  assert.equal(collectNodes(tree, n => n.type === 'button' && n.props?.className === 'bt-us-card-reset').length, 0)

  // Resolve in-flight save -> queued Reset flushes immediately.
  inflight.shift()()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(savedCalls.length, 2)
  assert.deepEqual(savedCalls[1], { usageModelColors: null })
  inflight.shift()()
  await new Promise(resolve => setTimeout(resolve, 0))

  // Debounced custom hex input flushes on unmount instead of being dropped.
  tree = draw()
  const colorInput = collectNodes(tree, n => n.type === 'input' && n.props?.type === 'color')[0]
  assert.ok(colorInput)
  colorInput.props.onChange({ target: { value: '#12ab34' } })
  assert.equal(savedCalls.length, 2, 'debounced change waits 160ms before sending')
  harness.unmount()
  assert.equal(savedCalls.length, 3, 'unmount flushes pending debounced color change')
  assert.deepEqual(savedCalls[2], {
    usageModelColors: { 'openrouter/anthropic/claude-sonnet-4-5': '#12ab34' },
  })
})
