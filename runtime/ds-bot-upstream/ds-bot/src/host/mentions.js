import { captureMentionRefs, sliceMentionRefs } from '../shared/mentions.js'
import { stripLongNote, stripToolCallTags } from '../shared/assistant-text.js'
import { SOURCE_KIND } from './constants.js'

const bookOf = sessionId => `mentions-${sessionId}`
const POST_HEADER = /^\[Group post from (?:[^\r\n]*\]\r?\n|[^\]\r\n]*\])/
const textBlocks = content => (Array.isArray(content) ? content : [])
  .filter(block => block?.type === 'text' && typeof block.text === 'string')
  .map(block => block.text)

export function install(rt) {
  const { ctx, ledger } = rt
  const recordOf = (sessionId, seq) => Number.isInteger(seq) && ledger.hasBook(bookOf(sessionId))
    ? ledger.record(bookOf(sessionId), seq) : undefined
  rt.sessionMentionRefs = (sessionId, seq) => recordOf(sessionId, seq)?.trimmed
  rt.assistantMentionRefs = (sessionId, seq) => recordOf(sessionId, seq)?.assistant
  rt.sessionMentionData = (sessionId, seq) => {
    if (!rt.isBotSession(sessionId) && !rt.roomOwners.has(sessionId) && !rt.pastOwners.has(sessionId)) return undefined
    const record = recordOf(sessionId, seq)
    if (record === undefined) return undefined
    const { seq: eventSeq, trimmed, ...refs } = record
    return refs
  }

  ctx.on('session/event', (session, event) => {
    const assistant = event?.type === 'assistant/message'
    const user = event?.type === 'user/message' && event.data?.source?.kind === 'user'
    const post = event?.type === 'user/message' && event.data?.source?.kind === SOURCE_KIND && event.data.source.role === 'post'
    if ((!assistant && !user && !post) || !Number.isInteger(event.seq)) return
    const sessionId = session?.id
    const room = rt.roomOf(sessionId)
    if (!room && !rt.isBotSession(sessionId)) return
    if (recordOf(sessionId, event.seq) !== undefined || rt.readOnly?.() !== undefined) return
    const bots = room && user ? room.members.map(rt.botOf).filter(Boolean) : Object.values(rt.state.bots)
    if (assistant) {
      const texts = textBlocks(event.data?.message?.content).map(stripToolCallTags).filter(text => text.trim() !== '')
      if (!texts.some(text => text.includes('@'))) return
      const refs = texts.map(text => captureMentionRefs(text, bots))
      ledger.append(bookOf(sessionId), { seq: event.seq, assistant: refs })
      return
    }
    const blocks = textBlocks(event.data.content)
    const text = blocks.join('\n')
    if (post) {
      const { source } = event.data
      const preview = blocks.map(stripToolCallTags).join('\n').replace(POST_HEADER, '')
      const shown = source.length === undefined ? preview : stripLongNote(preview)
      if (source.postMentionRefs === undefined && !shown.includes('@')) return
      const refs = source.postMentionRefs ?? captureMentionRefs(shown, bots)
      ledger.append(bookOf(sessionId), {
        seq: event.seq,
        trimmed: refs,
        post: refs,
        ...(source.wholePostMentionRefs === undefined ? {} : { wholePost: source.wholePostMentionRefs }),
      })
      return
    }
    if (!text.includes('@')) return
    const lines = captureMentionRefs(text, bots)
    const offset = text.length - text.trimStart().length
    ledger.append(bookOf(sessionId), {
      seq: event.seq,
      lines,
      joined: blocks.length <= 1 ? lines : captureMentionRefs(blocks.join(''), bots),
      trimmed: sliceMentionRefs(lines, offset, text.trimEnd().length),
    })
  })
}
