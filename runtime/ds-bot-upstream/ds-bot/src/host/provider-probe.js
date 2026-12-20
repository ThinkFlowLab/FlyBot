// Direct HTTP and stream probing helpers for provider discovery and connection tests.
// Keeps credential redaction, bounded body reads, no-redirect enforcement, and protocol
// request shapes isolated from provider settings persistence in `providers.js`.

import { maskSecrets } from '../shared/secret-mask.js'
import { sanitizeMaxTokens } from './provider-schema.js'

export const PROBE_TIMEOUT_MS = 20_000
const MAX_PROBE_BODY_BYTES = 64 * 1024
const MAX_LISTING_BODY_BYTES = 4 * 1024 * 1024
const ANTHROPIC_VERSION = '2023-06-01'
const MAX_ERROR_CHARS = 240
const TEST_MAX_TOKENS = 16

const capacity = (...candidates) => {
  for (const value of candidates) {
    if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value
  }
  return undefined
}

const nonEmpty = (...candidates) => {
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return undefined
}

export const isAuthStatus = status => status === 401 || status === 403

export function sanitizeProbeError(raw, secret) {
  let text = typeof raw === 'string' ? raw : String(raw ?? '')
  if (typeof secret === 'string' && secret.length >= 4) {
    text = text.replaceAll(secret, '[REDACTED]')
  }
  text = maskSecrets(text).replace(/\s+/g, ' ').trim()
  if (text.length > MAX_ERROR_CHARS) return `${text.slice(0, MAX_ERROR_CHARS - 1)}…`
  return text
}

export function statusFromError(error) {
  const direct = error?.status ?? error?.failure?.status
  if (Number.isInteger(direct) && direct >= 100 && direct <= 599) return direct
  const message = typeof error?.message === 'string' ? error.message : String(error ?? '')
  const match = /\b(?:answered\s+|HTTP[_ ]?)(4\d\d|5\d\d)\b/i.exec(message)
  return match ? Number(match[1]) : undefined
}

export function codeFromStatus(status, mode = 'model') {
  if (status === 401 || status === 403) return 'AUTH'
  if (status === 404) return mode === 'model' ? 'UNKNOWN_MODEL' : 'NOT_FOUND'
  if (status === 408 || status === 504) return 'TIMEOUT'
  if (status === 429) return 'RATE_LIMIT'
  if (status === 400 || status === 422) return 'INVALID_REQUEST'
  if (status >= 500) return 'SERVER'
  return 'HTTP_ERROR'
}

function isRedirectError(error) {
  const msg = `${error?.message ?? ''} ${error?.cause?.message ?? ''}`.toLowerCase()
  return msg.includes('redirect')
}

function isTimeoutError(error, signal) {
  if (signal?.aborted) {
    const reason = signal.reason
    if (reason?.code === 'TIMEOUT' || reason?.name === 'TimeoutError' || reason?.name === 'AbortError') return true
    return true
  }
  return error?.code === 'TIMEOUT' || error?.name === 'TimeoutError' || error?.name === 'AbortError'
}

async function readBoundedText(response, maxBytes, { rejectOverflow = false, firstSseEvent = false } = {}) {
  const declared = Number(response.headers?.get?.('content-length') ?? Number.NaN)
  if (rejectOverflow && Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel?.().catch(() => {})
    throw Object.assign(new Error(`Response exceeded ${maxBytes} bytes`), { code: 'DISCOVERY_FAILED' })
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = typeof response.text === 'function' ? await response.text() : ''
    if (rejectOverflow && Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw Object.assign(new Error(`Response exceeded ${maxBytes} bytes`), { code: 'DISCOVERY_FAILED' })
    }
    return text.slice(0, maxBytes)
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const byteLength = value?.byteLength ?? 0
      if (total + byteLength > maxBytes) {
        if (rejectOverflow) {
          throw Object.assign(new Error(`Response exceeded ${maxBytes} bytes`), { code: 'DISCOVERY_FAILED' })
        }
        const remaining = maxBytes - total
        if (remaining > 0) text += decoder.decode(value.subarray(0, remaining), { stream: false })
        break
      }
      total += byteLength
      text += decoder.decode(value, { stream: true })
      if (firstSseEvent && /(?:^|\r?\n)data:\s*\S[\s\S]*?\r?\n\r?\n/.test(text)) break
    }
    text += decoder.decode()
  } finally {
    await reader.cancel().catch(() => {})
  }
  return text
}

function errorFromObject(parsed) {
  if (Array.isArray(parsed)) return errorFromObject(parsed[0])
  if (!parsed || typeof parsed !== 'object') return undefined
  if (parsed.error && typeof parsed.error === 'object') {
    return nonEmpty(parsed.error.message, parsed.error.detail, parsed.error.status, parsed.error.type)
  }
  if (typeof parsed.error === 'string' && parsed.error.trim() !== '') return parsed.error.trim()
  if (parsed.type === 'error') return nonEmpty(parsed.message, parsed.detail)
  return undefined
}

function extractApiError(text, { requireErrorKey = false } = {}) {
  const trimmed = String(text ?? '').trim()
  if (trimmed === '') return undefined
  try {
    const parsed = JSON.parse(trimmed)
    const explicit = errorFromObject(parsed)
    if (explicit !== undefined) return explicit
    if (!requireErrorKey && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return nonEmpty(parsed.message, parsed.detail)
    }
    return undefined
  } catch {
    return undefined
  }
}

function extractSseError(text) {
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue
    const payload = line.slice(5).trim()
    if (payload === '' || payload === '[DONE]') continue
    const found = extractApiError(payload, { requireErrorKey: true })
    if (found !== undefined) return found
  }
  return undefined
}

function formatHttpFailure(status, bodyText, secret) {
  const detail = extractApiError(bodyText)
  if (detail !== undefined) return sanitizeProbeError(`HTTP ${status}: ${detail}`, secret)
  if (isAuthStatus(status)) return `HTTP ${status}: check the API key`
  return `HTTP ${status}`
}

function parseDeepSeekListing(body) {
  const rows = Array.isArray(body?.data)
    ? body.data.map(raw => ({ raw }))
    : (body?.models && typeof body.models === 'object' && !Array.isArray(body.models)
        ? Object.entries(body.models)
            .filter(([, raw]) => raw !== null && typeof raw === 'object' && !Array.isArray(raw))
            .map(([key, raw]) => ({ key, raw }))
        : null)
  if (rows === null) {
    throw Object.assign(new Error('The endpoint model listing has no "data" array; add models by id.'), { code: 'DISCOVERY_FAILED' })
  }
  const seen = new Set()
  const out = []
  for (const { key, raw } of rows) {
    if (!raw || typeof raw !== 'object') continue
    const id = nonEmpty(key, raw.id)
    if (id === undefined || seen.has(id)) continue
    seen.add(id)
    const caps = raw.capabilities && typeof raw.capabilities === 'object' ? raw.capabilities : undefined
    const name = nonEmpty(raw.name, raw.display_name, raw.displayName)
    const contextWindow = capacity(caps?.context_window, caps?.contextWindow, raw.contextWindow, raw.context_window, raw.context_length, raw.max_input_tokens)
    const maxTokens = sanitizeMaxTokens(contextWindow, capacity(caps?.max_output_tokens, caps?.maxOutputTokens, raw.maxOutputTokens, raw.max_output_tokens, raw.maxTokens, raw.max_tokens))
    const rawMods = caps?.input_modalities ?? caps?.inputModalities ?? raw.inputModalities ?? raw.input_modalities ?? raw.input
    const inputModalities = Array.isArray(rawMods) ? rawMods.filter(item => item === 'text' || item === 'image') : []
    out.push({
      id,
      ...(name && name !== id ? { name } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      ...(maxTokens ? { maxTokens } : {}),
      ...(inputModalities.length > 0 ? { inputModalities } : {}),
    })
  }
  return out
}

// Queries DeepSeek's listing endpoint (`{origin}/models` with `x-api-key`, matching
// `dsh-llm-deepseek-api-key`). When that returns 404 on a same-origin Anthropic proxy
// (or mock server), falls back once to `{root}/v1/models` on the same origin.
export async function fetchDeepSeekListing({ baseURL, apiKey, signal, fetchImpl = globalThis.fetch }) {
  const origin = new URL(baseURL).origin
  const originUrl = new URL('/models', origin).href
  const trimmed = baseURL.replace(/\/+$/, '')
  const root = trimmed.endsWith('/v1') ? trimmed.slice(0, -3) : trimmed
  const v1Url = `${root}/v1/models`
  const candidates = [{ url: originUrl, extra: {} }]
  try {
    if (v1Url !== originUrl && new URL(v1Url).origin === origin) {
      candidates.push({ url: v1Url, extra: { 'anthropic-version': ANTHROPIC_VERSION } })
    }
  } catch {}
  let response
  let lastUrl = originUrl
  for (let i = 0; i < candidates.length; i += 1) {
    const { url, extra } = candidates[i]
    lastUrl = url
    const headers = new Headers({ accept: 'application/json', ...extra })
    if (apiKey !== undefined) headers.set('x-api-key', apiKey)
    try {
      response = await fetchImpl(url, { method: 'GET', headers, redirect: 'error', signal })
    } catch (error) {
      if (isTimeoutError(error, signal)) throw Object.assign(new Error('Connection timed out'), { code: 'TIMEOUT' })
      if (isRedirectError(error)) throw Object.assign(new Error('The endpoint redirected the request; enter the final URL directly'), { code: 'DISCOVERY_FAILED' })
      throw Object.assign(new Error(sanitizeProbeError(`could not reach ${url}`, apiKey)), { code: 'DISCOVERY_FAILED' })
    }
    if (response.status === 404 && i + 1 < candidates.length) {
      await response.body?.cancel?.().catch(() => {})
      continue
    }
    break
  }
  if (!response.ok) {
    const errText = await readBoundedText(response, MAX_PROBE_BODY_BYTES).catch(() => '')
    throw Object.assign(new Error(formatHttpFailure(response.status, errText, apiKey)), { code: 'DISCOVERY_FAILED', status: response.status })
  }
  const text = await readBoundedText(response, MAX_LISTING_BODY_BYTES, { rejectOverflow: true })
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw Object.assign(new Error(sanitizeProbeError(`${lastUrl} did not answer with JSON`, apiKey)), { code: 'DISCOVERY_FAILED' })
  }
  return parseDeepSeekListing(parsed)
}

function buildProbeRequest({ baseURL, api, apiKey, extraHeaders, model, useMaxCompletionTokens = false }) {
  const base = baseURL.replace(/\/+$/, '')
  const headers = new Headers()
  if (extraHeaders && typeof extraHeaders === 'object' && !Array.isArray(extraHeaders)) {
    for (const [name, value] of Object.entries(extraHeaders)) {
      if (typeof value === 'string') headers.set(name, value)
    }
  }
  headers.set('content-type', 'application/json')
  headers.set('accept', 'application/json')
  if (api === 'anthropic-messages') {
    const root = base.endsWith('/v1') ? base.slice(0, -3) : base
    headers.set('anthropic-version', ANTHROPIC_VERSION)
    if (apiKey !== undefined) headers.set('x-api-key', apiKey)
    return {
      url: `${root}/v1/messages`,
      headers,
      body: { model, max_tokens: TEST_MAX_TOKENS, messages: [{ role: 'user', content: 'Hi' }], stream: false },
    }
  }
  if (api === 'google-generative-ai') {
    if (apiKey !== undefined) headers.set('x-goog-api-key', apiKey)
    return {
      url: `${base}/models/${encodeURIComponent(model)}:generateContent`,
      headers,
      body: { contents: [{ role: 'user', parts: [{ text: 'Hi' }] }], generationConfig: { maxOutputTokens: TEST_MAX_TOKENS } },
    }
  }
  if (api === 'openai-responses') {
    if (apiKey !== undefined) headers.set('authorization', `Bearer ${apiKey}`)
    return {
      url: `${base}/responses`,
      headers,
      body: { model, input: 'Hi', max_output_tokens: TEST_MAX_TOKENS, stream: false },
    }
  }
  if (apiKey !== undefined) headers.set('authorization', `Bearer ${apiKey}`)
  return {
    url: `${base}/chat/completions`,
    headers,
    body: {
      model,
      messages: [{ role: 'user', content: 'Hi' }],
      ...(useMaxCompletionTokens ? { max_completion_tokens: TEST_MAX_TOKENS } : { max_tokens: TEST_MAX_TOKENS }),
      stream: false,
    },
  }
}

function shouldRetryMaxCompletionTokens(errText) {
  if (typeof errText !== 'string' || errText === '') return false
  const mentionsBoth = /\bmax_tokens\b[\s\S]{0,120}\bmax_completion_tokens\b|\bmax_completion_tokens\b[\s\S]{0,120}\bmax_tokens\b/i.test(errText)
  if (!mentionsBoth) return false
  return /unsupported|not\s+supported|use\s+['"`]?max_completion_tokens|instead/i.test(errText)
}

export async function probeHttpModel({ baseURL, api, apiKey, headers: extraHeaders, model, signal, fetchImpl = globalThis.fetch }) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const req = buildProbeRequest({ baseURL, api, apiKey, extraHeaders, model, useMaxCompletionTokens: attempt === 1 })
    let response
    try {
      response = await fetchImpl(req.url, {
        method: 'POST',
        headers: req.headers,
        body: JSON.stringify(req.body),
        redirect: 'error',
        signal,
      })
    } catch (error) {
      if (isTimeoutError(error, signal)) return { ok: false, code: 'TIMEOUT', error: 'Connection timed out' }
      if (isRedirectError(error)) {
        return { ok: false, code: 'TRANSPORT', error: 'The endpoint redirected the request; enter the final URL directly' }
      }
      const sysCode = typeof error?.cause?.code === 'string' && error.cause.code !== '' ? ` (${error.cause.code})` : ''
      return { ok: false, code: 'TRANSPORT', error: sanitizeProbeError(`Could not reach ${req.url}${sysCode}`, apiKey) }
    }
    const contentType = String(response.headers?.get?.('content-type') ?? '').toLowerCase()
    if (!response.ok) {
      const errText = await readBoundedText(response, MAX_PROBE_BODY_BYTES).catch(() => '')
      if (attempt === 0 && api === 'openai-completions' && response.status === 400 && shouldRetryMaxCompletionTokens(errText) && !signal?.aborted) {
        continue
      }
      return {
        ok: false,
        status: response.status,
        code: codeFromStatus(response.status, 'model'),
        error: formatHttpFailure(response.status, errText, apiKey),
      }
    }
    if (contentType.includes('text/html')) {
      await response.body?.cancel?.().catch(() => {})
      return { ok: false, code: 'INVALID_RESPONSE', error: 'The endpoint returned HTML instead of an API response; check the endpoint URL' }
    }
    if (contentType.includes('text/event-stream')) {
      const chunkText = await readBoundedText(response, MAX_PROBE_BODY_BYTES, { firstSseEvent: true }).catch(() => '')
      const sseError = extractSseError(chunkText)
      if (sseError !== undefined) return { ok: false, code: 'SERVER', error: sanitizeProbeError(sseError, apiKey) }
      return { ok: true }
    }
    const bodyText = await readBoundedText(response, MAX_PROBE_BODY_BYTES).catch(() => '')
    if (/^\s*(?:<!doctype\s+html|<html\b)/i.test(bodyText)) {
      return { ok: false, code: 'INVALID_RESPONSE', error: 'The endpoint returned HTML instead of an API response; check the endpoint URL' }
    }
    let parsed
    try {
      parsed = JSON.parse(bodyText)
    } catch {
      return { ok: false, code: 'INVALID_RESPONSE', error: 'The endpoint did not answer with a valid JSON API response; check the endpoint URL' }
    }
    if (parsed === null || typeof parsed !== 'object') {
      return { ok: false, code: 'INVALID_RESPONSE', error: 'The endpoint did not answer with a valid JSON API response; check the endpoint URL' }
    }
    const embeddedError = errorFromObject(parsed)
    if (embeddedError !== undefined) {
      return { ok: false, code: 'SERVER', error: sanitizeProbeError(embeddedError, apiKey) }
    }
    return { ok: true }
  }
  return { ok: false, code: 'INVALID_REQUEST', error: 'HTTP 400' }
}

export async function probeStreamModel({ llm, provider, model, signal, secret }) {
  let sawOutput = false
  let finish
  const iterable = llm.stream({
    provider,
    model,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
    tools: [],
    maxTokens: TEST_MAX_TOKENS,
    purpose: 'provider-test',
    signal,
  })
  try {
    for await (const chunk of iterable) {
      if (chunk?.type === 'finish') {
        finish = chunk.reason
        break
      }
      if (
        chunk?.type === 'text-delta'
        || chunk?.type === 'thinking-delta'
        || chunk?.type === 'reasoning-delta'
        || (chunk?.type === 'block-start' && (chunk.blockType === 'text' || chunk.blockType === 'thinking' || chunk.blockType === 'reasoning'))
      ) {
        sawOutput = true
      }
    }
  } catch (error) {
    if (isTimeoutError(error, signal)) return { ok: false, code: 'TIMEOUT', error: 'Connection timed out' }
    const status = statusFromError(error)
    const code = typeof error?.code === 'string' && error.code !== '' ? error.code : (status ? codeFromStatus(status, 'model') : 'TRANSPORT')
    return {
      ok: false,
      ...(status !== undefined ? { status } : {}),
      code,
      error: sanitizeProbeError(error?.message || String(error), secret),
    }
  }
  if (finish?.kind === 'error') {
    const failure = finish.failure ?? {}
    const status = statusFromError(failure)
    const code = typeof failure.code === 'string' && failure.code !== '' ? failure.code : (status ? codeFromStatus(status, 'model') : 'SERVER')
    return {
      ok: false,
      ...(status !== undefined ? { status } : {}),
      code,
      error: sanitizeProbeError(failure.message || code, secret),
    }
  }
  if (finish?.kind === 'aborted') {
    if (isTimeoutError(finish.failure, signal)) return { ok: false, code: 'TIMEOUT', error: 'Connection timed out' }
    return { ok: false, code: 'ABORTED', error: sanitizeProbeError(finish.failure?.message || 'Test aborted', secret) }
  }
  if (finish?.kind === 'stop' || finish?.kind === 'max-tokens' || finish?.kind === 'tool-calls' || finish?.kind === 'refusal' || sawOutput) {
    return { ok: true }
  }
  return { ok: false, code: 'EMPTY_RESPONSE', error: 'The model returned an empty response' }
}
