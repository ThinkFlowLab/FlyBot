// Telegram Bot API adapter: getUpdates long polling in, sendMessage out. Parts of the
// protocol mapping follow dsh-im (MIT, © 2026 xmanrui — see NOTICE).
import { chunkTelegram, hasVisibleTelegramText, telegramGraphemes, telegramGraphemeEnds, telegramHtmlText, telegramPrefixEnd, toPlain, unescapeTelegramHtml } from '../format.js'
import { discardBody, FILE_LIMIT, IMAGE_LIMIT, readCappedBytes } from './media.js'
import { retryDelay, retryWait } from './retry.js'

const CLOUD_API = 'https://api.telegram.org'
const TEXT_LIMIT = 4096
const POLL_TIMEOUT = 50
// Cloud Bot API `getFile` rejects files larger than 20 MiB.
const TELEGRAM_MAX_FILE_BYTES = 20 * 1024 * 1024
const UPDATES = ['message', 'callback_query']

const reason = (error) => {
  const text = [error, error?.cause].map(part => String(part?.message ?? part ?? '')).filter(Boolean).join(': ')
  return text.slice(0, 300) || 'error'
}

const nameOf = (from) => {
  const name = [from?.first_name, from?.last_name].filter(Boolean).join(' ').trim()
  return from?.username ? `@${from.username}` : (name || String(from?.id ?? ''))
}

export default {
  id: 'telegram',

  async check(fields, env) {
    const token = String(fields.token ?? '').trim()
    if (token === '') throw new Error('Paste the bot token first')
    const me = await callApi(env, token, 'getMe', {})
    if (typeof me?.id !== 'number' || typeof me.username !== 'string') throw new Error('Telegram did not say who this token belongs to')
    return { account: { id: String(me.id), name: `@${me.username}` } }
  },

  connect(fields, env, handlers) {
    const token = String(fields.token ?? '').trim()
    const api = apiBase(env)
    const isCloudApi = api === CLOUD_API
    const base = `${api}/bot${token}`
    const fileBase = `${api}/file/bot${token}`
    let stopped = false
    // Every call in flight keeps its own controller, so stop() ends them all —
    // a long poll must not outlive the adapter by ~65 s and collide with the
    // restarted one (Telegram answers 409).
    const inFlight = new Set()
    let selfName = ''

    const call = async (method, params, { download = false, timeout = 30_000, limit = FILE_LIMIT } = {}) => {
      const abort = new AbortController()
      inFlight.add(abort)
      if (stopped) abort.abort(stoppedError())
      const timer = setTimeout(() => abort.abort(new Error('timeout')), timeout)
      timer.unref?.()
      try {
        const response = await env.fetch(download ? `${fileBase}/${method}` : `${base}/${method}`, download ? { signal: abort.signal } : {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(params),
          signal: abort.signal,
        })
        if (download) {
          if (!response.ok) {
            await discardBody(response)
            // 429 (and any 5xx/network failure further down) can succeed on a
            // retry: only a genuine client error is permanent. Marking 429
            // permanent stripped the attachment and advanced the offset past
            // a message that a retry would have delivered whole.
            throw Object.assign(new Error(`Telegram answered ${response.status}`), { status: response.status, permanent: response.status >= 400 && response.status < 500 && response.status !== 429 })
          }
          const got = await readCappedBytes(response, limit)
          if (got.overLimit || got.bytes === undefined) {
            throw Object.assign(new Error(`exceeds ${Math.round(limit / (1024 * 1024))} MB download limit`), { permanent: true })
          }
          return got.bytes
        }
        const body = await response.json().catch(() => ({}))
        if (!body.ok) {
          const error = new Error(String(body.description ?? `Telegram answered ${response.status}`))
          error.status = body.error_code ?? response.status
          if (body.parameters?.retry_after !== undefined) error.retryAfter = Number(body.parameters.retry_after)
          error.permanent = error.status >= 400 && error.status < 500 && error.status !== 429
          throw error
        }
        return body.result
      } catch (error) {
        if (stopped) throw stoppedError()
        if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
          const timeout = new Error('Telegram did not answer in time')
          timeout.unknown = true
          throw timeout
        }
        throw error
      } finally {
        clearTimeout(timer)
        inFlight.delete(abort)
      }
    }
    const stoppedError = () => Object.assign(new Error('stopped'), { stopped: true })

    const getMe = async () => {
      const me = await call('getMe', {})
      selfName = me.username ? `@${me.username}` : ''
      return me
    }

    const strip = (text) => {
      if (selfName === '') return text
      const field = /(?:^|\n)\d+:/.exec(text)?.index ?? text.length
      const header = text.slice(0, field).replace(/(?<![\w.@])@\w+(?![\w.-])/g, mention => mention === selfName ? '' : mention)
      return header.trimStart() + text.slice(field)
    }

    const fetchMedia = async (item, kind) => {
      const label = item.file_name ? `${kind} "${item.file_name}"` : kind
      const sizeNote = typeof item.file_size === 'number' && item.file_size > 0
        ? ` (${(item.file_size / (1024 * 1024)).toFixed(1)} MB)`
        : ''
      if (isCloudApi && typeof item.file_size === 'number' && item.file_size > TELEGRAM_MAX_FILE_BYTES) {
        env.log?.warn?.('ds-bot im: telegram %s not fetched: file is too big (%s bytes)', kind, item.file_size)
        return { note: `[Telegram ${label}${sizeNote} could not be downloaded: exceeds Telegram Bot API 20 MB download limit. Tell the user.]` }
      }
      try {
        const file = await call('getFile', { file_id: item.file_id })
        // A successful getFile without the optional file_path is not a
        // transient failure: Telegram documented the field as absent when the
        // file cannot be downloaded, so retrying the identical call can never
        // produce it. Degrading to the user-facing note here keeps the
        // message's text flowing instead of wedging every later update behind
        // an attachment that will never arrive.
        if (!file?.file_path) throw Object.assign(new Error('Telegram did not return a file path'), { permanent: true })
        const data = await call(file.file_path, {}, { download: true, timeout: 60_000, limit: kind === 'photo' ? IMAGE_LIMIT : FILE_LIMIT })
        return { file, data }
      } catch (error) {
        if (error?.stopped || stopped) throw error
        // A download that can succeed on a second try — a network drop, a
        // timeout, a rate limit or a server-side 5xx — must fail the whole
        // update so the batch loop holds the offset and the message is retried
        // complete. Only genuine permanent failures (4xx, oversize) degrade to
        // the user-facing note.
        const permanent = error?.permanent === true
          || (typeof error?.status === 'number' && error.status >= 400 && error.status < 500 && error.status !== 429)
        if (!permanent) throw error
        const why = reason(error)
        env.log?.warn?.('ds-bot im: telegram %s not fetched: %s', kind, why)
        const detail = /file is too big/i.test(why)
          ? 'exceeds Telegram Bot API 20 MB download limit'
          : why
        return { note: `[Telegram ${label}${sizeNote} could not be downloaded: ${detail}. Tell the user.]` }
      }
    }

    const fileBlocks = async (message) => {
      const images = []
      const files = []
      const notes = []
      const photoItems = Array.isArray(message.photo) ? message.photo.filter(item => item !== null && typeof item === 'object') : []
      const photo = photoItems.length > 0 ? photoItems.reduce((a, b) => ((b?.file_size ?? 0) > (a?.file_size ?? 0) ? b : a)) : undefined
      if (photo?.file_id !== undefined) {
        const got = await fetchMedia(photo, 'photo')
        if (got.data !== undefined) images.push({ mediaType: 'image/jpeg', data: Buffer.from(got.data).toString('base64') })
        else if (got.note !== undefined) notes.push(got.note)
      }
      // Check animation before document: Telegram also sets document on animations for compatibility.
      const media = [
        ['video', message.video],
        ['animation', message.animation],
        ['video_note', message.video_note],
        ['document', message.document],
        ['voice', message.voice],
        ['audio', message.audio],
      ].find(([, item]) => item?.file_id !== undefined)
      if (media !== undefined) {
        const [kind, item] = media
        const got = await fetchMedia(item, kind)
        if (got.data !== undefined) {
          files.push({ name: item.file_name ?? got.file.file_path?.split('/').pop() ?? kind, data: got.data })
        } else if (got.note !== undefined) {
          notes.push(got.note)
        }
      }
      return { images, files, notes }
    }

    const onUpdate = async (update) => {
      if (update.message !== undefined) {
        // A null or non-object payload cannot even be identified: skip the
        // piecewise instead of throwing — one malformed frame must never wedge
        // every valid update behind it.
        if (update.message === null || typeof update.message !== 'object') {
          env.log?.warn?.('ds-bot im: telegram skipped a malformed message frame')
          return
        }
        const message = update.message
        const chat = (message.chat !== null && typeof message.chat === 'object') ? message.chat : {}
        const kind = chat.type === 'private' ? 'direct' : 'group'
        const from = (message.from !== null && typeof message.from === 'object') ? message.from : {}
        const raw = String(message.text ?? message.caption ?? '')
        const entities = Array.isArray(message.entities) ? message.entities : []
        const mentioned = kind === 'group' && (
          (selfName !== '' && raw.includes(selfName))
          || entities.some(entity => entity?.type === 'mention' && raw.slice(entity.offset, entity.offset + entity.length) === selfName)
          || message.reply_to_message?.from?.is_bot === true && selfName !== '' && message.reply_to_message?.from?.username === selfName.slice(1)
          || /^\/\w+@/.test(raw) && raw.toLowerCase().includes(selfName.toLowerCase())
        )
        // The host drops a group message that does not address the Bot, so its
        // media is never fetched: a download that keeps failing would otherwise
        // hold the offset and stall every later update behind a message no one reads.
        const { images, files, notes } = kind === 'group' && !mentioned
          ? { images: [], files: [], notes: [] }
          : await fileBlocks(message)
        const body = kind === 'group' ? strip(raw) : raw
        await handlers.onMessage({
          chat: { key: String(chat.id), kind, title: chat.title ?? nameOf(from) },
          sender: { id: String(from.id ?? ''), name: nameOf(from) },
          text: [body, ...notes].filter(Boolean).join('\n'),
          images,
          files,
          mentioned,
          messageId: message.message_id,
        })
        return
      }
      if (update.callback_query !== undefined) {
        if (update.callback_query === null || typeof update.callback_query !== 'object') {
          env.log?.warn?.('ds-bot im: telegram skipped a malformed callback frame')
          return
        }
        const query = update.callback_query
        const message = (query.message !== null && typeof query.message === 'object') ? query.message : {}
        const chat = (message.chat !== null && typeof message.chat === 'object') ? message.chat : {}
        const from = (query.from !== null && typeof query.from === 'object') ? query.from : {}
        await call('answerCallbackQuery', { callback_query_id: query.id }).catch(() => {})
        // Answering the callback was another network round trip: the adapter may
        // have been stopped while it was in flight, and delivering the action now
        // must not look like a failure (which would wedge this update's retry).
        if (stopped) throw stoppedError()
        await handlers.onAction({
          chat: { key: String(chat.id), kind: chat.type === 'private' ? 'direct' : 'group', title: chat.title ?? nameOf(from) },
          sender: { id: String(from.id ?? ''), name: nameOf(from) },
          data: String(query.data ?? ''),
          messageId: message.message_id,
          // The platform's own callback id: the host dedupes redelivered actions
          // by it and derives the card answer's idempotency request id from it.
          id: query.id === undefined || query.id === null ? undefined : String(query.id),
        })
      }
    }

    let attempt = 0
    let deliveryFailures = 0
    let ready = false
    // The first getMe is part of the poll loop: a network failure there is a retry,
    // not the end of the connection (#1119). A refused token stops instead.
    const poll = async () => {
      while (!stopped) {
        try {
          if (!ready) {
            const me = await getMe()
            ready = true
            attempt = 0
            handlers.onStatus({ state: 'ready', account: { id: String(me.id), name: selfName || String(me.id) } })
          }
          const updates = await call('getUpdates', { offset: env.runtime.get().offset ?? 0, timeout: POLL_TIMEOUT, allowed_updates: UPDATES }, { timeout: (POLL_TIMEOUT + 15) * 1000 })
          // A getupdates answer that is not an array of update objects is a
          // malformed transport frame, not an idle poll: nothing in it can be
          // trusted, so it is retried like a network failure rather than treated
          // as an empty batch.
          if (!Array.isArray(updates)) throw Object.assign(new Error('Telegram answered a malformed update list'), { malformed: true })
          let batchComplete = true
          for (const update of updates) {
            if (stopped) return
            // A non-object frame cannot even be identified by update_id: skip it
            // so one malformed entry never wedges the whole batch. Any object
            // without a numeric update_id never moves the offset, so it cannot
            // be confirmed either — same treatment.
            if (update === null || typeof update !== 'object') {
              env.log?.warn?.('ds-bot im: telegram skipped a malformed update frame')
              continue
            }
            // Delivery errors are handled entirely inside this batch loop and
            // NEVER escape into the outer getUpdates transport error handler,
            // where error.permanent or a 409 status would fatally stop the whole
            // Telegram connection for what is a problem of one update.
            //
            // The offset moves only past an update that was delivered: a
            // retryable failure breaks out of the batch with the offset
            // unadvanced, and the next poll re-reads this update (and everything
            // behind it) after a bounded backoff. A delivery failure the host
            // marks permanent — one that can never succeed no matter how often
            // the identical update is retried, like a corrupt target session —
            // is logged and skipped past instead of head-of-line blocking every
            // later update forever. Updates the handler ignores (no message, no
            // callback) resolve like any other, so an unsupported update can
            // never block the queue either.
            try {
              await onUpdate(update)
            } catch (error) {
              if (error?.stopped === true || stopped) return
              if (error?.permanent === true) {
                env.log?.warn?.('ds-bot im: telegram update %s can never be delivered, skipping: %s', update.update_id, reason(error))
              } else {
                env.log?.warn?.('ds-bot im: telegram update failed, will retry: %s', reason(error))
                deliveryFailures += 1
                batchComplete = false
                await retryWait(retryDelay(deliveryFailures - 1))
                if (stopped) return
                break
              }
            }
            if (stopped) return
            if (typeof update.update_id === 'number') env.runtime.set({ offset: update.update_id + 1 })
          }
          if (batchComplete) {
            // The failure counter resets only once a whole batch landed; a host
            // that keeps refusing backs off further with every retry instead of
            // re-polling in a tight loop.
            deliveryFailures = 0
            attempt = 0
            handlers.onStatus({ state: 'ready' })
          }
        } catch (error) {
          if (error.stopped || stopped) return
          if (error.status === 409) {
            handlers.onStatus({ state: 'error', error: 'A webhook or another program uses this bot' })
            return
          }
          // A refused token will not fix itself; a network failure is retried at the
          // preset's retry_after, or after a growing wait.
          if (error?.permanent === true) {
            handlers.onStatus({ state: 'error', error: reason(error) })
            return
          }
          handlers.onStatus({ state: 'retrying', error: reason(error) })
          const wait = error.retryAfter !== undefined ? Math.max(0, Number(error.retryAfter)) * 1000 : retryDelay(attempt)
          attempt += 1
          await retryWait(wait)
        }
      }
    }
    void poll()

    const send = async (chat, { text, buttons }) => {
      const chunks = chunkTelegram(text, TEXT_LIMIT)
      let messageId
      for (const [index, chunk] of chunks.entries()) {
        const markup = index === chunks.length - 1 && buttons?.length > 0
          ? { reply_markup: { inline_keyboard: buttons.map(button => [{ text: button.label, callback_data: button.data }]) } }
          : {}
        const sendOne = async (body) => {
          try {
            return await call('sendMessage', { chat_id: chat.key, text: body, parse_mode: 'HTML', ...markup })
          } catch (error) {
            // Telegram rejects entities it cannot parse; the same text goes plain.
            if (body !== chunk.text && /can't parse entities|parse entities/i.test(String(error?.message ?? ''))) {
              return await call('sendMessage', { chat_id: chat.key, text: chunk.text, ...markup })
            }
            throw error
          }
        }
        const sent = await sendOne(chunk.html)
        messageId = sent?.message_id ?? messageId
      }
      return { messageId }
    }

    const sendImage = async (chat, image) => {
      const bytes = Buffer.isBuffer(image?.data) ? image.data : Buffer.from(image?.data ?? [])
      if (bytes.byteLength === 0) throw Object.assign(new Error('Empty image'), { permanent: true })
      const upload = async (method, field) => {
        const form = new FormData()
        form.append('chat_id', String(chat.key))
        form.append(field, new Blob([bytes], { type: image.mediaType || 'image/png' }), image.name || 'image.png')
        const abort = new AbortController()
        inFlight.add(abort)
        if (stopped) abort.abort(stoppedError())
        const timer = setTimeout(() => abort.abort(new Error('timeout')), 30_000)
        try {
          const response = await env.fetch(`${base}/${method}`, { method: 'POST', body: form, signal: abort.signal })
          const body = await response.json().catch(() => ({}))
          if (!body.ok) {
            const error = new Error(String(body.description ?? `Telegram answered ${response.status}`))
            error.status = body.error_code ?? response.status
            if (body.parameters?.retry_after !== undefined) error.retryAfter = Number(body.parameters.retry_after)
            error.permanent = error.status >= 400 && error.status < 500 && error.status !== 429
            throw error
          }
          return { messageId: body.result?.message_id }
        } catch (error) {
          if (stopped) throw stoppedError()
          if (abort.signal.aborted || error?.name === 'AbortError' || error?.name === 'TimeoutError') {
            throw Object.assign(new Error('Telegram did not answer in time'), { unknown: true })
          }
          throw error
        } finally {
          clearTimeout(timer)
          inFlight.delete(abort)
        }
      }
      if (image.mediaType === 'image/gif') return upload('sendAnimation', 'animation')
      try {
        return await upload('sendPhoto', 'photo')
      } catch (error) {
        // Tall screenshots or WebP files can exceed sendPhoto's dimension/format limits;
        // fall back to sendDocument so the user still gets the original image intact.
        if (/PHOTO_INVALID_DIMENSIONS|IMAGE_PROCESS_FAILED|PHOTO_SAVE_FILE_INVALID/i.test(String(error?.message ?? ''))) {
          return upload('sendDocument', 'document')
        }
        throw error
      }
    }

    return {
      send,
      sendImage,
      edit: async (chat, messageId, { text, buttons, sentLength }) => {
        const markup = { reply_markup: { inline_keyboard: (buttons ?? []).map(button => [{ text: button.label, callback_data: button.data }]) } }
        const pair = editedPair(text, sentLength)
        try {
          await call('editMessageText', { chat_id: chat.key, message_id: messageId, text: pair.html, parse_mode: 'HTML', ...markup })
        } catch (error) {
          if (/can't parse entities|parse entities/i.test(String(error?.message ?? ''))) {
            await call('editMessageText', { chat_id: chat.key, message_id: messageId, text: pair.text, ...markup })
            return
          }
          throw error
        }
      },
      typing: chat => call('sendChatAction', { chat_id: chat.key, action: 'typing' }).catch(() => {}),
      stop: () => {
        stopped = true
        for (const abort of inFlight) abort.abort(stoppedError())
      },
    }
  },
}

const points = text => Array.from(text).length

const escapeHtmlChar = ch => (ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : ch)

function trimTelegramEnd(text) {
  let end = 0
  for (const { index, segment } of telegramGraphemes(text)) {
    if (hasVisibleTelegramText(segment)) end = index + segment.length
  }
  return text.slice(0, end)
}

// Keep the trailing answer within Telegram's message limit without breaking entities.
function plainTailPair(tail, limit) {
  const plain = toPlain(tail)
  if (!hasVisibleTelegramText(plain)) return null
  const sliceTail = source => {
    const segments = Array.from(telegramGraphemes(source))
    let start = source.length
    let remaining = limit
    for (let i = segments.length - 1; i >= 0 && remaining > 0; i -= 1) {
      const { index, segment } = segments[i]
      const chars = Array.from(segment)
      if (chars.length > remaining) {
        if (chars.length > limit) start -= chars.slice(-remaining).join('').length
        break
      }
      start = index
      remaining -= chars.length
    }
    return source.slice(start)
  }
  const suffix = sliceTail(plain)
  const text = hasVisibleTelegramText(suffix) ? suffix : sliceTail(trimTelegramEnd(plain))
  return hasVisibleTelegramText(text) ? { html: Array.from(text, escapeHtmlChar).join(''), text } : null
}

// The {html, text} pair an edit has to write. `send` spreads a long reply over several
// messages and answers with the last one's id, so the edit belongs to that message's
// own chunk — the first chunk would put the head of the reply back over the tail the
// message already shows. A settled card arrives as the card plus `\n— <answer>`, with
// `sentLength` marking how much of it was already sent: cutting the combined text again
// moves every boundary, and a card already near the limit comes out as the answer alone.
// The trim keeps what fits of the chunk the message holds and appends what came after,
// and it stays inside the rendered pair instead of cutting raw markup: a trim through
// an `<b>…</b>` pair produces markup Telegram rejects, and the plain-text fallback
// would then lose the formatting of the whole message.
function editedPair(text, sentLength) {
  const whole = String(text ?? '')
  if (!Number.isFinite(sentLength) || sentLength <= 0 || sentLength >= whole.length) {
    const chunks = chunkTelegram(whole, TEXT_LIMIT)
    const last = chunks.at(-1) ?? { html: '', text: '' }
    if (chunks.length > 1 && sentLength !== whole.length) {
      const plain = trimTelegramEnd(toPlain(whole))
      const lastLine = plain.slice(plain.lastIndexOf('\n') + 1)
      if (!trimTelegramEnd(last.text).endsWith(lastLine)) return plainTailPair(whole, TEXT_LIMIT) ?? last
    }
    return last
  }
  const split = telegramGraphemes(whole).containing(sentLength).index
  const sent = whole.slice(0, split)
  const tail = whole.slice(split)
  const tailChunks = chunkTelegram(tail, TEXT_LIMIT)
  if (tailChunks.length === 0) {
    // Nothing came after the sent part: the message keeps exactly the chunk it showed.
    return chunkTelegram(sent, TEXT_LIMIT).at(-1) ?? { html: '', text: '' }
  }
  if (tailChunks.length > 1 || points(tail.slice(trimTelegramEnd(tail).length)) >= TEXT_LIMIT) {
    // The appended tail alone exceeds one message, including padding the chunker
    // may have dropped. Keep its full visible suffix, matching Discord and Feishu.
    return plainTailPair(tail, TEXT_LIMIT) ?? tailChunks.at(-1)
  }
  const tailPair = tailChunks[0]
  // The parts join with the line break the leading newline of `tail` meant, so that
  // break is part of the budget beside both rendered forms.
  const roomHtml = TEXT_LIMIT - points(tailPair.html) - 1
  const roomText = TEXT_LIMIT - points(tailPair.text) - 1
  const head = chunkTelegram(sent, TEXT_LIMIT).at(-1) ?? { html: '', text: '' }
  const keptHtml = trimHtml(head.html, roomHtml)
  const keptText = head.text.slice(0, telegramPrefixEnd(head.text, roomText))
  const join = (kept, addition) => kept === '' ? addition : addition === '' ? kept : `${kept}\n${addition}`
  return { html: join(keptHtml, tailPair.html), text: join(keptText, tailPair.text) }
}

// The longest prefix of the rendered HTML inside `budget` characters, closing whatever
// elements the cut leaves open. Tags and entities count toward the budget the same way
// the chunker counts them (whole input characters), a text cut never lands inside an
// entity, and an element that cannot be opened and closed inside what is left is not
// started at all.
function trimHtml(html, budget) {
  const limit = Number.isFinite(budget) ? Math.max(0, Math.trunc(budget)) : 0
  const closingCost = stack => stack.reduce((sum, open) => sum + open.length + 3, 0)
  const ends = telegramGraphemeEnds(telegramHtmlText(html))
  const stack = []
  let used = 0
  let visibleAt = 0
  let at = 0
  let end = 0
  let close = ''
  while (at < html.length) {
    // Cost is counted in code points, the unit the chunker measures the limit in.
    // Tags and entities are ASCII, so their code-point count is their length.
    let cost = 1
    let name = ''
    let closing = false
    let next = at + 1
    if (html[at] === '<') {
      const end = html.indexOf('>', at)
      if (end === -1) break
      cost = end - at + 1
      closing = html[at + 1] === '/'
      name = /^<\/?([a-z]+)/.exec(html.slice(at, end + 1))?.[1] ?? ''
      next = end + 1
    } else if (html[at] === '&') {
      const entity = /^&(?:amp|lt|gt|quot);/.exec(html.slice(at, at + 6))
      if (entity !== null) {
        cost = entity[0].length
        next = at + cost
      }
    } else if (html.codePointAt(at) > 0xffff) {
      // One whole code point: a cut must not land between the halves of a surrogate pair.
      next = at + 2
    }
    // Stopping right after this token must leave room for the elements still open then:
    // an element that cannot be opened and closed inside the budget is not started at all.
    let afterCost = closingCost(stack)
    if (!closing && name !== '') afterCost += name.length + 3
    if (closing && name !== '' && stack.at(-1) === name) afterCost -= name.length + 3
    if (used + cost + afterCost > limit) break
    if (!closing && name !== '') stack.push(name)
    else if (closing && name !== '' && stack.at(-1) === name) stack.pop()
    if (name === '') {
      visibleAt += unescapeTelegramHtml(html.slice(at, next)).length
      if (ends.has(visibleAt)) {
        end = next
        close = stack.slice().reverse().map(open => `</${open}>`).join('')
      }
    }
    used += cost
    at = next
  }
  return html.slice(0, end) + close
}

const apiBase = env => String(env.config?.api ?? 'https://api.telegram.org').replace(/\/+$/, '')

// One Bot API call without the connection's abort bookkeeping, used by `check`
// before a connection exists.
async function callApi(env, token, method, params) {
  const response = await env.fetch(`${apiBase(env)}/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(params),
  })
  const body = await response.json().catch(() => ({}))
  if (!body.ok) throw new Error(String(body.description ?? `Telegram answered ${response.status}`))
  return body.result
}
