// Images for text-only models. Every model may take images; before a Session request
// reaches a model that cannot read them, each image becomes text from a vision model.
// Texts are kept per attachment, so later requests repeat the same words and the
// prompt cache still hits.
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { carryPrefixReusableCompaction, isSessionPrefixWarm } from './cache-prefix.js'
import { OCR_CACHE_MAX, OCR_PROMPT, OCR_RETRY_MS, OCR_TIMEOUT_MS } from './constants.js'
import { replaceFile } from './files.js'
import { assembleLlmStream } from './models.js'
import { splitRef } from './text.js'

const DEFAULT_MAX_LIVE_IMAGES = 4
const DEFAULT_WARM_MAX_LIVE_IMAGES = 10
const DEFAULT_OFFLOAD_PRESSURE_RATIO = 0.5
const DEFAULT_WARM_OFFLOAD_PRESSURE_RATIO = 0.8

// ---------------------------------------------------------------------------
// Offloaded-image placeholder wording (#2976).
//
// DSH routes project an offloaded image block through offloadedImageText(), whose
// "image omitted to fit request image limits" reads as if the image was never
// seen at all: on a follow-up turn the model denies having received it and
// retracts its own accurate earlier description. The replacements below are
// emitted here instead — before any route's projection — so the block the model
// reads says what actually happened, and never uses the word "omitted".
//
// Prompt-cache contract: the wording for one image occurrence is a pure function
// of the durable block plus whether a non-empty assistant reply followed its
// owning message BEFORE the `image/offload` event that offloaded that occurrence.
// Both the offload event and the assistant reply are durable in the session log,
// so once offloaded the wording for that position never mutates on later turns —
// including images offloaded on their very first turn via `IMAGE_OFFLOAD_REQUIRED`
// before the model ever saw them.

// Null prototype: a media type is attacker-controlled input, so the lookup
// must never resolve prototype members like 'toString'.
const offloadImageExtensions = Object.assign(Object.create(null), {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
})

function offloadedImageIdentity(attachment) {
  const id = String(attachment?.attachmentId ?? 'unknown')
  return typeof attachment?.name === 'string' && attachment.name !== '' ? `${JSON.stringify(attachment.name)} (${id})` : id
}

function offloadedImageMeta(attachment) {
  const width = attachment?.width
  const height = attachment?.height
  const sized = typeof width === 'number' && Number.isFinite(width) && width > 0
    && typeof height === 'number' && Number.isFinite(height) && height > 0
  const mediaType = typeof attachment?.mediaType === 'string' && attachment.mediaType !== '' ? attachment.mediaType : undefined
  if (!sized || mediaType === undefined) return { detail: '', mediaType }
  return { detail: ` (${width}x${height}px, ${mediaType})`, mediaType }
}

function offloadedImageAccessText(attachment, readonlyPath) {
  const { detail, mediaType } = offloadedImageMeta(attachment)
  const copy = mediaType !== undefined && offloadImageExtensions[mediaType] !== undefined
    ? ` Copy it to a writable path ending in ${offloadImageExtensions[mediaType]} before editing.`
    : ' Copy it to a writable path before editing.'
  return ` A normalized copy (read-only; it may have been resized or re-encoded, so its dimensions, format, and byte size may differ from the source) is saved at ${JSON.stringify(readonlyPath)}${detail}.${copy}`
}

/**
 * Deterministic replacement text for one offloaded image block. Never says the
 * image was "omitted": when the conversation already contains a reply to it
 * (`deliveredEarlier`), the text says it was delivered as an image on its own
 * turn and was later removed from replays to save context, so earlier
 * observations stand; otherwise it says only that this request does not include
 * it. Both forms name the read-only normalized copy and how to inspect it when
 * a path is available, or say to ask the user for the image again when none is.
 * @param {object} block - the offloaded image block (never mutated).
 * @param {{deliveredEarlier: boolean, readonlyPath?: string, inspectTool?: string}} options
 *   `inspectTool` names how the audience reads images (the read_image tool for
 *   Bot sessions; local agents read files with their own image tools).
 * @returns {{type: 'text', text: string}} replacement text block.
 */
export function formatOffloadedImageBlock(block, { deliveredEarlier, readonlyPath, inspectTool = 'read_image' } = {}) {
  const identity = offloadedImageIdentity(block?.attachment)
  const path = typeof readonlyPath === 'string' && readonlyPath !== '' ? readonlyPath : undefined
  const access = path === undefined
    ? ' No readable copy of it is available here, so ask the user to attach the image again if it is needed.'
    : `${offloadedImageAccessText(block?.attachment, path)} To inspect it again, read that copy with ${inspectTool}.`
  const text = deliveredEarlier === true
    ? `[Image ${identity} was delivered to you as an image on its original turn of this conversation — anything you already observed or answered from it was really seen and stays valid. It was later removed from the replayed history to save context, so it is not visible in this request.${access}]`
    : `[Image ${identity} is not included in this request: it was removed to fit request image limits.${access}]`
  return { type: 'text', text }
}

/**
 * Positions whose messages are followed by at least one assistant message.
 * Read the result with the message itself: `lookup.get(message) === true` means
 * the conversation already shows a reply after it, so an offloaded image in it
 * was part of a turn the model answered. Weak keys keep no extra references.
 * @param {readonly object[]} messages - request history in model order.
 * @returns {WeakMap<object, boolean>}
 */
export function assistantAnsweredMessages(messages) {
  const lookup = new WeakMap()
  let seen = false
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message !== null && typeof message === 'object') lookup.set(message, seen)
    if (message?.role === 'assistant') seen = true
  }
  return lookup
}

const isNonEmptyAssistantEvent = (event) => {
  if (event?.type !== 'assistant/message') return false
  const content = event.data?.message?.content ?? event.data?.content
  return content === undefined || (Array.isArray(content) && content.length > 0)
}

/**
 * Determine, from a session's durable event log, whether each offloaded image
 * occurrence (`targetSeq:imageIndex`) already had a non-empty `assistant/message`
 * after its owning message before the `image/offload` event that offloaded it.
 *
 * When an image is offloaded on its very first turn (before any assistant reply
 * follows that message — e.g. an in-turn `IMAGE_OFFLOAD_REQUIRED` retry), the
 * model never saw it inline, so even after the assistant replies from text alone
 * on that turn, later turns must still report `false` instead of claiming the
 * model previously saw the image.
 *
 * @param {object | undefined} session
 * @returns {Map<string, boolean> | undefined}
 */
export function offloadedImageDeliveryHistory(session) {
  if (typeof session?.eventAt !== 'function' || !Number.isInteger(session.seq)) return undefined
  const baseSeq = Number.isInteger(session.baseSeq) && session.baseSeq >= 0 ? session.baseSeq : 0
  const delivered = new Map()
  const deliveredBySeq = new Map()
  const originBySeq = new Map()
  const recordDelivered = (targetSeq, imageIndex, seenBeforeOffload) => {
    const key = `${targetSeq}:${imageIndex}`
    if (!delivered.has(key)) delivered.set(key, seenBeforeOffload)
    let perSeq = deliveredBySeq.get(targetSeq)
    if (perSeq === undefined) deliveredBySeq.set(targetSeq, perSeq = new Map())
    if (!perSeq.has(imageIndex)) perSeq.set(imageIndex, seenBeforeOffload)
  }
  let lastAssistantSeq = -1
  for (let seq = baseSeq; seq < session.seq; seq += 1) {
    const event = session.eventAt(seq)
    if (event === undefined || event === null) continue
    if (isNonEmptyAssistantEvent(event)) {
      lastAssistantSeq = seq
      continue
    }
    // Compaction/pruning replacement events (e.g. tool-result pruner) replace the
    // original event's seq on the surface while preserving its offloaded image blocks.
    // Carry forward both the original owning seq and any prior offload-delivery flags
    // through `sourceEventSeqs` so compacted tool images keep their true delivery history.
    if (Array.isArray(event.sourceEventSeqs) && event.sourceEventSeqs.length > 0) {
      let earliestOrigin
      for (const srcSeq of event.sourceEventSeqs) {
        if (!Number.isInteger(srcSeq)) continue
        const srcOrigin = originBySeq.get(srcSeq) ?? srcSeq
        if (earliestOrigin === undefined || srcOrigin < earliestOrigin) earliestOrigin = srcOrigin
        const prior = deliveredBySeq.get(srcSeq)
        if (prior !== undefined) {
          for (const [imageIndex, seenBeforeOffload] of prior) {
            recordDelivered(seq, imageIndex, seenBeforeOffload)
          }
        }
      }
      if (earliestOrigin !== undefined) originBySeq.set(seq, earliestOrigin)
    }
    if (event.type !== 'image/offload' || !Array.isArray(event.data?.targets)) continue
    for (const target of event.data.targets) {
      if (!Number.isInteger(target?.seq) || !Array.isArray(target.imageIndexes)) continue
      const ownerSeq = originBySeq.get(target.seq) ?? target.seq
      const seenBeforeOffload = lastAssistantSeq > ownerSeq
      for (const imageIndex of target.imageIndexes) {
        if (!Number.isInteger(imageIndex)) continue
        recordDelivered(target.seq, imageIndex, seenBeforeOffload)
      }
    }
  }
  return delivered
}

const hasOffloadedImage = message => Array.isArray(message?.content)
  && message.content.some(block => block?.type === 'image' && block?.offloaded === true)

export function offloadTargets(session, beforeSeq) {
  const targets = []
  for (const seq of session.surface.nodes) {
    if (seq >= beforeSeq) continue
    const event = session.eventAt(seq)
    if (event?.type !== 'user/message' && event?.type !== 'tool/result') continue
    const message = session.deriveEventMessage(event)
    const imageIndexes = []
    let imageIndex = 0
    for (const block of message?.content ?? []) {
      if (block?.type !== 'image') continue
      if (block.offloaded !== true) imageIndexes.push(imageIndex)
      imageIndex += 1
    }
    if (imageIndexes.length > 0) targets.push({ seq, imageIndexes })
  }
  return targets
}

const liveImageCount = targets => targets.reduce((count, target) => count + target.imageIndexes.length, 0)

function oldestOffloadTargets(targets, count) {
  const selected = []
  let remaining = count
  for (const target of targets) {
    if (remaining <= 0) break
    const imageIndexes = target.imageIndexes.slice(0, remaining)
    if (imageIndexes.length > 0) selected.push({ seq: target.seq, imageIndexes })
    remaining -= imageIndexes.length
  }
  return selected
}

export function install(rt) {
  const { ctx, config, home } = rt

  // `textOnlyModels` names models whose provider claims image input but rejects it.
  const textOnlyModels = new Set(config.textOnlyModels ?? [])
  const explicitMaxLive = Number.isInteger(config.imageOffloadMaxLive) && config.imageOffloadMaxLive >= 0
  const maxLiveImages = explicitMaxLive
    ? config.imageOffloadMaxLive
    : DEFAULT_MAX_LIVE_IMAGES
  const explicitPressureRatio = typeof config.imageOffloadPressureRatio === 'number'
    && config.imageOffloadPressureRatio > 0
    && config.imageOffloadPressureRatio <= 1
  const pressureRatio = explicitPressureRatio
    ? config.imageOffloadPressureRatio
    : DEFAULT_OFFLOAD_PRESSURE_RATIO
  const ocrPath = join(home, 'ocr.json')
  let ocrCache = null
  let ocrWriting = Promise.resolve()
  const OCR_FAILED_MAX = 500
  const ocrPending = new Map()
  const ocrFailed = new Map()
  const checkedSessions = new WeakSet()
  const sessionsWithImages = new Set()
  let closed = false

  const noteOcrFailed = (id) => {
    const now = Date.now()
    if (ocrFailed.size >= OCR_FAILED_MAX) {
      for (const [key, entry] of ocrFailed) {
        if (now - entry.at >= OCR_RETRY_MS) ocrFailed.delete(key)
      }
      while (ocrFailed.size >= OCR_FAILED_MAX) ocrFailed.delete(ocrFailed.keys().next().value)
    }
    if (ocrFailed.has(id)) ocrFailed.delete(id)
    ocrFailed.set(id, { at: now })
  }

  const liveImages = message => Array.isArray(message?.content)
    && message.content.some(block => block?.type === 'image' && !block.offloaded)

  const liveFiles = message => Array.isArray(message?.content)
    && message.content.some(block => block?.type === 'file')

  const eventHasLiveImage = (session, event) => {
    if (event?.type !== 'user/message' && event?.type !== 'tool/result') return false
    const direct = event.type === 'user/message' ? event.data?.content : event.data?.message?.content
    if (Array.isArray(direct)) return direct.some(block => block?.type === 'image' && block.offloaded !== true)
    try {
      return liveImages(session?.deriveEventMessage?.(event))
    } catch {
      return true
    }
  }

  async function readsImages(provider, model) {
    if (textOnlyModels.has(`${provider}/${model}`)) return false
    try {
      const info = await ctx.llm.resolveModelInfo(provider, model)
      return info.inputModalities === undefined || info.inputModalities.includes('image')
    } catch {
      return true
    }
  }

  // The configured `ocrModel` first, then served models that declare image input, the
  // DSH default among them first. A provider with no key set is skipped.
  async function ocrRoute() {
    const models = (await rt.catalog()).filter(entry => entry.needsKey !== true && rt.isLocalAgentRef?.(entry.ref) !== true)
    const served = new Set(models.map(entry => entry.ref))
    const declared = models.filter(entry => entry.input?.includes('image')).map(entry => entry.ref)
    const fallback = rt.defaultRef()
    for (const ref of new Set([config.ocrModel, ...declared.filter(ref => ref === fallback), ...declared])) {
      const route = splitRef(ref)
      if (route && served.has(ref) && await readsImages(route.provider, route.model)) return { ref, ...route }
    }
    return undefined
  }

  async function loadOcr() {
    if (ocrCache !== null) return
    try {
      ocrCache = new Map(Object.entries(JSON.parse(await readFile(ocrPath, 'utf8'))))
    } catch (error) {
      if (error?.code !== 'ENOENT') rt.warn('ds-bot: unreadable OCR cache %s: %s', ocrPath, error)
      ocrCache = new Map()
    }
  }

  function saveOcr() {
    while (ocrCache.size > OCR_CACHE_MAX) ocrCache.delete(ocrCache.keys().next().value)
    const snapshot = JSON.stringify(Object.fromEntries(ocrCache))
    ocrWriting = ocrWriting.then(async () => {
      await mkdir(home, { recursive: true })
      const temp = `${ocrPath}.${process.pid}.tmp`
      await writeFile(temp, snapshot, 'utf8')
      await replaceFile(temp, ocrPath)
    }).catch(error => rt.warn('ds-bot: OCR cache write failed: %s', error))
  }

  // `sessionId` is the Session the reading is for; its usage counts there.
  async function readImage(attachment, sessionId) {
    const route = await ocrRoute()
    if (route === undefined) throw new Error('no vision model is available')
    const callOptions = {
      provider: route.provider,
      model: route.model,
      sessionId,
      messages: rt.tagUsage([{ role: 'user', content: [{ type: 'image', attachment }, { type: 'text', text: OCR_PROMPT }] }], { sessionId, kind: 'image' }),
      maxTokens: 8192,
      signal: AbortSignal.timeout(OCR_TIMEOUT_MS),
    }
    const assembler = await (rt.assembleLlm ? rt.assembleLlm(callOptions) : assembleLlmStream(ctx, callOptions, { backoff: rt.config?.llmRetryBackoff }))
    const finish = assembler.finish
    if (finish.kind === 'error' || finish.kind === 'aborted') {
      const err = new Error(finish.failure?.message ?? finish.kind)
      if (finish.failure?.code !== undefined) err.code = finish.failure.code
      if (finish.failure?.status !== undefined) err.status = finish.failure.status
      throw err
    }
    const text = assembler.blocks().filter(block => block.type === 'text').map(block => block.text).join('\n').trim()
    if (text === '') throw new Error('the vision model returned no text')
    const model = (await rt.catalog()).find(entry => entry.ref === route.ref)?.name ?? route.model
    return { text, model }
  }

  // Resolves to the cached reading, or to null when the image cannot be read now.
  async function imageReading(attachment, sessionId) {
    const id = String(attachment.attachmentId)
    if (ocrCache.has(id)) return ocrCache.get(id)
    const failed = ocrFailed.get(id)
    if (failed) {
      if (Date.now() - failed.at < OCR_RETRY_MS) return null
      ocrFailed.delete(id)
    }
    if (!ocrPending.has(id)) {
      ocrPending.set(id, readImage(attachment, sessionId).then((reading) => {
        ocrCache.set(id, reading)
        ocrFailed.delete(id)
        saveOcr()
        return reading
      }, (error) => {
        rt.warn('ds-bot: could not read image %s: %s', id, error)
        noteOcrFailed(id)
        return null
      }).finally(() => ocrPending.delete(id)))
    }
    return ocrPending.get(id)
  }

  const imageLabel = attachment => (attachment.name
    ? `"${attachment.name}"`
    : `sha256:${String(attachment.attachmentId).slice('sha256:'.length, 'sha256:'.length + 8)}`)

  // processPathFromHostPath returns undefined when this execution world cannot
  // read that host file (a remote or sandboxed backend): that is a refusal, not
  // a missing hook, so the raw host path must never leak into model-facing text.
  // Only an fs service without the hook at all falls back to the host path,
  // because there the harness host and the execution world are the same.
  function imagePath(attachment) {
    try {
      const hostPath = ctx.get?.('attachments')?.imageHostPath?.(attachment)
      if (hostPath === undefined) return undefined
      const fs = ctx.get?.('fs')
      return typeof fs?.processPathFromHostPath === 'function'
        ? fs.processPathFromHostPath(hostPath)
        : hostPath
    } catch {
      return undefined
    }
  }

  // When DeepSeek OCR is on, a model in a team session can call read_document
  // on the upload itself; the note names it with the full attachment id, which
  // the model otherwise never sees (the file handle only carries the digest's
  // head). `team` false on plain DSH sessions, whose agent has no read_document.
  const ocrHint = (attachment, team = true) => rt.servicePrefs?.().ocr === true && team
    ? ` To read it with DeepSeek's document recognition, call read_document with attachment_id "${attachment.attachmentId}".`
    : ''

  // An uploaded file reaches every model only as handle text whose saved path is
  // a private DSH address read_document must refuse. With OCR on, a note after
  // each file block names the attachment_id that reads the upload itself; the
  // file block stays for the route's own projection, and with OCR off nothing
  // changes. The note is deterministic, so a request this listener already
  // rewrote is recognised by its text and passed through instead of hinted
  // again. Only team sessions get the note: read_document is a team tool, so a
  // plain DSH session's model could never answer it.
  const fileHintText = attachment => `[For document recognition of this upload, call read_document with attachment_id "${attachment.attachmentId}"; do not pass its storage path.]`

  function fileHint(attachment) {
    if (rt.servicePrefs?.().ocr !== true || attachment?.attachmentId === undefined) return undefined
    return { type: 'text', text: fileHintText(attachment) }
  }

  function withFileHints(messages, team) {
    if (team !== true || !messages.some(liveFiles)) return messages
    let hinted = false
    const rewritten = messages.map(message => (liveFiles(message)
      ? {
          ...message,
          content: message.content.flatMap((block, index, blocks) => {
            if (block?.type !== 'file') return [block]
            const next = blocks[index + 1]
            if (block.attachment?.attachmentId !== undefined && next?.type === 'text' && next.text === fileHintText(block.attachment)) return [block]
            const hint = fileHint(block.attachment)
            if (hint === undefined) return [block]
            hinted = true
            return [block, hint]
          }),
        }
      : message))
    return hinted ? rewritten : messages
  }

  // read_document is a team tool: a plain DSH session's model could never answer it,
  // so only team sessions get the hints (an rt without isBotSession treats none as team).
  const isTeamSession = sessionId => rt.isBotSession?.(sessionId) === true

  function imageAsText(attachment, reading, team) {
    const label = imageLabel(attachment)
    const path = imagePath(attachment)
    const saved = path === undefined ? '' : ` Read-only copy saved at ${JSON.stringify(path)}.`
    const ocr = ocrHint(attachment, team)
    return {
      type: 'text',
      text: reading === null
        ? `[Image ${label}: you cannot see images and it could not be read right now.${saved}${ocr} Ask the user what it shows if it matters.]`
        : `[Image ${label}.${saved} You cannot see images, so ${reading.model} read it for you:${ocr}]\n${reading.text}\n[End of image ${label}]`,
    }
  }

  // Members read the group as text, so a picture posted there reaches every member,
  // vision model or not, as its reading; the image block itself also rides with the
  // prompt for members whose model or tools can inspect it directly.
  async function imagesForGroup(attachments, sessionId) {
    await loadOcr()
    return Promise.all(attachments.map(async (attachment) => {
      const reading = await imageReading(attachment, sessionId)
      const label = imageLabel(attachment)
      const path = imagePath(attachment)
      const saved = path === undefined ? '' : ` (read-only copy saved at ${JSON.stringify(path)})`
      // Keep the log line neutral when OCR is unavailable: vision-capable members still
      // receive the raw image block alongside this line, and text-only members get their
      // own "you cannot see images" fallback from withImagesAsText().
      const ocr = ocrHint(attachment)
      return reading === null
        ? `[Image ${label}${saved} attached${ocr}]`
        : `[Image ${label}${saved}, read by ${reading.model}:${ocr}]\n${reading.text}\n[End of image ${label}]`
    }))
  }

  async function withImagesAsText(messages, sessionId) {
    await loadOcr()
    const images = new Map()
    for (const message of messages) {
      if (!liveImages(message)) continue
      for (const block of message.content) {
        if (block?.type === 'image' && !block.offloaded) images.set(String(block.attachment.attachmentId), block.attachment)
      }
    }
    const readings = new Map(await Promise.all([...images].map(async ([id, attachment]) => [id, await imageReading(attachment, sessionId)])))
    const team = isTeamSession(sessionId)
    return messages.map(message => (liveImages(message)
      ? {
          ...message,
          content: message.content.map(block => (block?.type === 'image' && !block.offloaded
            ? imageAsText(block.attachment, readings.get(String(block.attachment.attachmentId)), team)
            : block)),
        }
      : message))
  }

  // Offloaded image blocks become their deterministic placeholder text before
  // any route's own projection can label them "omitted". Only Bot sessions are
  // rewritten: a classic session stays upstream-pure, and its read_image tool
  // set is not guaranteed. Local-agent routes are skipped here because their
  // adapter projects the same blocks itself — the CLI has no read_image tool
  // and reads files with its own tools, so it needs its audience's wording.
  // The projection never mutates the caller's messages.
  function withOffloadedImagesAsText(messages, session) {
    if (!messages.some(hasOffloadedImage)) return messages
    const answered = assistantAnsweredMessages(messages)
    const history = offloadedImageDeliveryHistory(session)
    let seqByMessage
    let locByBlock
    let surfaceMsgs
    if (history !== undefined && history.size > 0
      && Array.isArray(session?.surface?.nodes) && typeof session?.deriveEventMessage === 'function') {
      seqByMessage = new WeakMap()
      locByBlock = new WeakMap()
      surfaceMsgs = []
      for (const seq of session.surface.nodes) {
        const event = session.eventAt(seq)
        if (event === undefined || event === null) continue
        const derived = session.deriveEventMessage(event)
        if (derived === undefined || derived === null) continue
        surfaceMsgs.push({ seq, message: derived })
        if (typeof derived === 'object') seqByMessage.set(derived, seq)
        if (hasOffloadedImage(derived)) {
          let imageIndex = 0
          for (const block of derived.content) {
            if (block?.type !== 'image') continue
            if (block.offloaded === true) locByBlock.set(block, { seq, imageIndex })
            imageIndex += 1
          }
        }
      }
    }
    return messages.map((message, msgIndex) => {
      if (!hasOffloadedImage(message)) return message
      const messageAnswered = answered.get(message) === true
      const messageSeq = seqByMessage?.get(message)
        ?? (surfaceMsgs !== undefined && surfaceMsgs.length === messages.length && surfaceMsgs[msgIndex]?.message?.role === message.role
          ? surfaceMsgs[msgIndex].seq
          : undefined)
      let imageIndex = 0
      return {
        ...message,
        content: message.content.map((block) => {
          if (block?.type !== 'image') return block
          const currentImageIndex = imageIndex
          imageIndex += 1
          if (block.offloaded !== true) return block
          let deliveredEarlier = messageAnswered
          if (deliveredEarlier && history !== undefined) {
            const loc = locByBlock?.get(block)
              ?? (messageSeq !== undefined ? { seq: messageSeq, imageIndex: currentImageIndex } : undefined)
            if (loc !== undefined) {
              const key = `${loc.seq}:${loc.imageIndex}`
              if (history.has(key)) deliveredEarlier = history.get(key) === true
            }
          }
          return formatOffloadedImageBlock(block, {
            deliveredEarlier,
            readonlyPath: imagePath(block.attachment),
          })
        }),
      }
    })
  }

  ctx.on('llm/stream', (options, next) => {
    const incoming = options.messages ?? []
    // The synchronous fast path must not read isBotSession: session ownership is
    // populated inside rt.load(), so on a cold start it answers false for a real
    // Bot session and its offloaded images would fall through to the route's own
    // "omitted" projection. isLocalAgentRef is load-independent (a pure function
    // of the provider name), so the offloaded-image case can still be filtered
    // here; the bot/team checks run after the load below.
    const notLocalAgent = rt.isLocalAgentRef?.(`${options.provider}/${options.model}`) !== true
    if (rt.isCacheAffinityRewritten?.(options) || options.sessionId === undefined || rt.ownRequest(options)
      || !(incoming.some(liveImages) || incoming.some(liveFiles) || (notLocalAgent && incoming.some(hasOffloadedImage)))) return next()
    return (async function* imagesAsTextOrPass() {
      await rt.load()
      const bot = notLocalAgent && isTeamSession(options.sessionId)
      const session = bot
        ? (ctx.get?.('agents')?.get?.(options.sessionId)?.session ?? ctx.get?.('sessions')?.get?.(options.sessionId))
        : undefined
      const projected = bot ? withOffloadedImagesAsText(incoming, session) : incoming
      const hinted = withFileHints(projected, isTeamSession(options.sessionId))
      // `next` cannot take new messages, so a rewritten request starts over. Its
      // file blocks are already followed by their hints and its converted
      // images are text, so this listener lets that request through untouched.
      if (rt.roomOf(options.sessionId) !== undefined || await readsImages(options.provider, options.model) || !hinted.some(liveImages)) {
        yield* hinted === incoming ? next() : ctx.llm.stream(carryPrefixReusableCompaction(options, { ...options, messages: hinted }))
        return
      }
      yield* ctx.llm.stream(carryPrefixReusableCompaction(options, { ...options, messages: await withImagesAsText(hinted, options.sessionId) }))
    })()
  })

  ctx.on('session/event', (session, event) => {
    const id = session?.id
    if (typeof id === 'string' && eventHasLiveImage(session, event)) sessionsWithImages.add(id)
  })

  ctx.on('agent/disposed', ({ agent }) => {
    if (agent?.session) checkedSessions.delete(agent.session)
    const id = agent?.session?.id ?? agent?.id
    if (typeof id === 'string') sessionsWithImages.delete(id)
  })
  rt.onSessionReleased?.((id, { agent } = {}) => {
    const session = agent?.session ?? ctx.get?.('sessions')?.get?.(id)
    if (session) checkedSessions.delete(session)
    sessionsWithImages.delete(id)
  })

  const lastTurnEnd = (session) => {
    if (typeof session?.eventAt !== 'function') return undefined
    const latest = (session.seq ?? 0) - 1
    if (!Number.isInteger(latest) || latest < 0) return undefined
    const floor = Math.max(0, latest - 199)
    for (let seq = latest; seq >= floor; seq -= 1) {
      const event = session.eventAt(seq)
      if (event?.type === 'turn/end') return event
    }
    return undefined
  }

  const isFailedOrAbortedTurn = (session) => {
    const kind = lastTurnEnd(session)?.data?.reason?.kind
    return kind === 'error' || kind === 'aborted'
  }

  const pressureTriggered = async (session, { warm = false } = {}) => {
    if (maxLiveImages === 0) return true
    if (typeof rt.contextRuntime?.linesForSession !== 'function') return false
    try {
      const route = session.requestHeader?.()?.config
      const routeOpt = route?.provider && route?.model ? { route } : undefined
      // Prefer workingTokens so self-compacted local CLI sessions are not judged by
      // cumulative DSH log size; fall back to sessionTokens for lightweight harnesses.
      const tokens = typeof rt.contextRuntime.measure === 'function'
        ? rt.contextRuntime.measure(session, routeOpt)?.workingTokens
        : rt.sessionTokens?.(session)
      if (!Number.isFinite(tokens)) return false
      const lines = await rt.contextRuntime.linesForSession(session, {
        ...(routeOpt ?? {}),
        checkRatio: config.checkRatio,
        checkTokens: config.checkTokens,
      })
      const effectiveRatio = warm && !explicitPressureRatio
        ? Math.max(pressureRatio, DEFAULT_WARM_OFFLOAD_PRESSURE_RATIO)
        : pressureRatio
      return Number.isFinite(lines?.check) && lines.check > 0 && tokens >= lines.check * effectiveRatio
    } catch {
      return false
    }
  }

  const offloadSelection = (candidates, highPressure, { warm = false } = {}) => {
    const liveCount = liveImageCount(candidates)
    if (liveCount === 0) return { liveCount, targets: [], keepsLive: false }
    if (highPressure) return { liveCount, targets: candidates, keepsLive: false }
    const limit = warm && !explicitMaxLive ? Math.max(maxLiveImages, DEFAULT_WARM_MAX_LIVE_IMAGES) : maxLiveImages
    if (liveCount <= limit) return { liveCount, targets: [], keepsLive: true }
    return {
      liveCount,
      targets: oldestOffloadTargets(candidates, liveCount - limit),
      keepsLive: limit > 0,
    }
  }

  // Reclaims earlier-turn images on a cold-cache wakeup (zero extra prefix miss).
  async function offloadColdImages(session, { beforeSeq } = {}) {
    if (closed || rt.readOnly() !== undefined || !session || !Number.isInteger(beforeSeq)) return 0
    if (!ctx.sessions.messageProjections.some(projection => projection.type === 'image/offload')) return 0
    const candidates = offloadTargets(session, beforeSeq)
    if (liveImageCount(candidates) === 0) return 0
    const highPressure = await pressureTriggered(session, { warm: false })
    const selection = offloadSelection(candidates, highPressure, { warm: false })
    if (selection.targets.length === 0) return 0
    session.append('image/offload', { targets: selection.targets })
    await ctx.sessions.flush(session)
    return selection.targets.reduce((count, target) => count + target.imageIndexes.length, 0)
  }

  ctx.on('agent/status', ({ agent, status }) => {
    if (status !== 'idle' || !agent?.session || !rt.isBotSession(agent.id) || rt.readOnly() !== undefined) return
    const session = agent.session
    const sessionId = session.id ?? agent.id
    if (checkedSessions.has(session) && !sessionsWithImages.has(sessionId)) return
    const isLiveSession = () => (
      !closed
      && rt.readOnly() === undefined
      && rt.isBotSession(agent.id)
      && agent.session === session
    )
    const blockedBeforeLock = () => (
      rt.isSwitchingPart?.(sessionId) === true
      || rt.isCheckingContext?.(sessionId) === true
      || rt.isCompactingPart?.(sessionId) === true
      || (agent.status !== undefined && agent.status !== 'idle')
      || isFailedOrAbortedTurn(session)
    )
    if (blockedBeforeLock()) {
      sessionsWithImages.add(sessionId)
      return
    }
    const beforeSeq = session.seq
    sessionsWithImages.delete(sessionId)
    setImmediate(() => {
      void (async () => {
        let entered = false
        let maintenanceSignal
        const runOffload = async (signal) => {
          entered = true
          maintenanceSignal = signal
          if (!isLiveSession()) return
          const blockedInsideLock = () => (
            signal?.aborted
            || rt.isSwitchingPart?.(sessionId) === true
            || rt.isCheckingContext?.(sessionId) === true
            || rt.isCompactingPart?.(sessionId) === true
            || isFailedOrAbortedTurn(session)
          )
          if (blockedInsideLock()) {
            sessionsWithImages.add(sessionId)
            return
          }
          const initialCandidates = offloadTargets(session, beforeSeq)
          if (liveImageCount(initialCandidates) === 0) {
            checkedSessions.add(session)
            return
          }
          const warm = isSessionPrefixWarm(session)
          const highPressure = await pressureTriggered(session, { warm })
          if (!isLiveSession()) return
          if (blockedInsideLock()) {
            sessionsWithImages.add(sessionId)
            return
          }
          const selection = offloadSelection(offloadTargets(session, beforeSeq), highPressure, { warm })
          if (selection.liveCount === 0) {
            checkedSessions.add(session)
            return
          }
          if (selection.targets.length === 0) {
            sessionsWithImages.add(sessionId)
            return
          }
          session.append('image/offload', { targets: selection.targets })
          await ctx.sessions.flush(session)
          if (selection.keepsLive) sessionsWithImages.add(sessionId)
          else checkedSessions.add(session)
        }
        try {
          if (!isLiveSession()) return
          if (!ctx.sessions.messageProjections.some(projection => projection.type === 'image/offload')) return
          if (blockedBeforeLock()) {
            sessionsWithImages.add(sessionId)
            return
          }
          // Pre-check read-only before acquiring `runMaintenance` so text-only or
          // already-offloaded sessions never contend with idle context checks.
          const candidates = offloadTargets(session, beforeSeq)
          if (liveImageCount(candidates) === 0) {
            checkedSessions.add(session)
            return
          }
          const warm = isSessionPrefixWarm(session)
          const highPressure = await pressureTriggered(session, { warm })
          if (!isLiveSession()) return
          if (blockedBeforeLock()) {
            sessionsWithImages.add(sessionId)
            return
          }
          const selection = offloadSelection(candidates, highPressure, { warm })
          if (selection.targets.length === 0) {
            sessionsWithImages.add(sessionId)
            return
          }
          if (typeof agent.runMaintenance === 'function') {
            await agent.runMaintenance(runOffload)
          } else {
            await runOffload(undefined)
          }
        } catch (error) {
          if (isLiveSession()) sessionsWithImages.add(sessionId)
          if (
            typeof agent.runMaintenance === 'function'
            && (!entered || maintenanceSignal?.aborted || error?.code === 'busy' || error?.code === 'cancelled' || error?.name === 'AbortError')
          ) {
            return
          }
          rt.warn('ds-bot: old images for %s not offloaded: %s', agent.id, error)
        }
      })()
    })
  })

  ctx.effect?.(() => () => {
    closed = true
    sessionsWithImages.clear()
    ocrFailed.clear()
  }, 'ds-bot: images cleanup')

  Object.assign(rt, { imagesForGroup, offloadColdImages })
}
