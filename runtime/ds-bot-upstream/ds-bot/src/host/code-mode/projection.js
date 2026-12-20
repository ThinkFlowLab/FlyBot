import { createToolResultMessage } from '@deepseek-ai/dsh-llm'

const SCRIPT_TOOL_NAMES = new Set(['run_code', 'wait_for_script'])
const MAX_NOTE_CHARS = 500
const BOILERPLATE_LINE_RE = /^\[Script (?:completed|cancelled|running)\b.*\]$/
const EMPTY_OUTPUT_RE = /^\(script completed with no output\)$/i
const UNSETTLED_DISPATCH_TEXT = 'Tool call did not complete before the script ended.'

function toolCallIdOf(message) {
  if (!message || message.role !== 'tool') return undefined
  return message.toolCallId ?? message.callId ?? message.source?.callId
}

function serializeToolArguments(args) {
  if (typeof args === 'string') return args
  if (args === undefined) return '{}'
  try {
    return JSON.stringify(args)
  } catch {
    return '{}'
  }
}

function normalizeToolContent(content) {
  if (Array.isArray(content)) {
    return content.length > 0 ? content : [{ type: 'text', text: '' }]
  }
  if (typeof content === 'string') {
    return [{ type: 'text', text: content }]
  }
  if (content === undefined || content === null) {
    return [{ type: 'text', text: '' }]
  }
  try {
    return [{ type: 'text', text: JSON.stringify(content) }]
  } catch {
    return [{ type: 'text', text: String(content) }]
  }
}

function textBlocksOf(content) {
  if (typeof content === 'string') return [content]
  if (!Array.isArray(content)) return []
  return content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
}

function isStatusTrailerJson(line) {
  if (!line.startsWith('{') || !line.endsWith('}')) return false
  try {
    const parsed = JSON.parse(line)
    return Boolean(parsed && typeof parsed.toolCallId === 'string' && typeof parsed.status === 'string')
  } catch {
    return false
  }
}

function isRunningSnapshotText(raw) {
  const trimmed = raw.trim()
  if (trimmed === '') return false
  if (/^\[Script running\b/.test(trimmed)) return true
  const lines = trimmed.split('\n')
  const last = lines[lines.length - 1]?.trim() ?? ''
  if (!last.startsWith('{') || !last.endsWith('}')) return false
  try {
    const parsed = JSON.parse(last)
    return Boolean(parsed && parsed.status === 'running' && typeof parsed.toolCallId === 'string')
  } catch {
    return false
  }
}

function stripScriptBoilerplate(raw) {
  const lines = raw.split('\n').filter(line => {
    const trimmed = line.trim()
    if (trimmed === '') return false
    if (BOILERPLATE_LINE_RE.test(trimmed)) return false
    if (EMPTY_OUTPUT_RE.test(trimmed)) return false
    if (isStatusTrailerJson(trimmed)) return false
    return true
  })
  return lines.join('\n').trim()
}

function truncateNote(text, maxChars = MAX_NOTE_CHARS) {
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars - 1)}…`
}

function extractRunCodeNote(resultMessage) {
  if (!resultMessage) return ''
  const raw = textBlocksOf(resultMessage.content).join('\n').trim()
  if (raw === '') return ''
  const cleaned = stripScriptBoilerplate(raw)
  if (cleaned === '') return ''
  const prefix = resultMessage.isError ? '[Script error]' : '[Script output]'
  return `${prefix} ${truncateNote(cleaned)}`
}

function extractWaitNote(resultMessage) {
  if (!resultMessage) return ''
  const raw = textBlocksOf(resultMessage.content).join('\n').trim()
  if (raw === '' || isRunningSnapshotText(raw)) return ''
  const cleaned = stripScriptBoilerplate(raw)
  if (cleaned === '') return ''
  const prefix = resultMessage.isError ? '[Script error]' : '[Script result]'
  return `${prefix} ${truncateNote(cleaned)}`
}

function hasSubstantiveContent(blocks) {
  if (!Array.isArray(blocks) || blocks.length === 0) return false
  return blocks.some(block => {
    if (!block) return false
    if (block.type === 'tool-call') return true
    if (block.type === 'text') return typeof block.text === 'string' && block.text.trim() !== ''
    if (block.type === 'reasoning') return false
    return true
  })
}

function indexPtcDispatches(events) {
  const byParent = new Map()
  if (!Array.isArray(events)) return byParent

  const ensureParent = parentId => {
    let map = byParent.get(parentId)
    if (map === undefined) {
      map = new Map()
      byParent.set(parentId, map)
    }
    return map
  }

  for (const event of events) {
    if (!event || (event.type !== 'tool/ptc-dispatch-start' && event.type !== 'tool/ptc-dispatch')) continue
    const data = event.data
    if (!data || typeof data !== 'object') continue
    const parentId = data.parentCallId ?? data.rootCallId
    if (typeof parentId !== 'string' || parentId === '') continue
    const dispatches = ensureParent(parentId)
    const subCallId = typeof data.subCallId === 'string' && data.subCallId !== ''
      ? data.subCallId
      : `${parentId}:ptc:${dispatches.size + 1}`

    if (event.type === 'tool/ptc-dispatch-start') {
      if (!dispatches.has(subCallId)) {
        dispatches.set(subCallId, {
          subCallId,
          name: data.name,
          arguments: data.arguments,
          settled: false,
          isError: false,
          content: undefined,
        })
      }
      continue
    }

    const existing = dispatches.get(subCallId)
    if (existing !== undefined) {
      existing.name = data.name ?? existing.name
      if (data.arguments !== undefined) existing.arguments = data.arguments
      existing.settled = true
      existing.isError = Boolean(data.isError)
      existing.content = data.content
    } else {
      dispatches.set(subCallId, {
        subCallId,
        name: data.name,
        arguments: data.arguments,
        settled: true,
        isError: Boolean(data.isError),
        content: data.content,
      })
    }
  }

  return byParent
}

function eventToMessage(event) {
  if (!event || typeof event !== 'object') return undefined
  const data = event.data
  if (!data || typeof data !== 'object') return undefined
  switch (event.type) {
    case 'user/message':
      return data.role === 'user' ? data : data.message
    case 'system/message':
    case 'developer/message':
    case 'assistant/message': {
      const msg = data.message ?? (typeof data.role === 'string' ? data : undefined)
      if (!msg || !Array.isArray(msg.content) || msg.content.length === 0) return undefined
      return msg
    }
    case 'tool/result':
      return data.message ?? (data.role === 'tool' ? data : undefined)
    default:
      return undefined
  }
}

function extractMessagesFromEvents(events) {
  if (!Array.isArray(events) || events.length === 0) return []
  const nodes = []
  for (const event of events) {
    const message = eventToMessage(event)
    if (message === undefined) continue
    const op = event.surfaceOp
    if (op && typeof op === 'object' && op.kind === 'replace' && typeof op.startSeq === 'number' && typeof op.endSeq === 'number') {
      const startIdx = nodes.findIndex(node => node.seq === op.startSeq)
      const endIdx = nodes.findIndex(node => node.seq === op.endSeq)
      if (startIdx !== -1 && endIdx !== -1 && startIdx <= endIdx) {
        nodes.splice(startIdx, endIdx - startIdx + 1, { seq: event.seq, message })
        continue
      }
    }
    nodes.push({ seq: event.seq, message })
  }
  return nodes.map(node => node.message)
}

export function hasScriptToolCalls(messages) {
  for (const message of messages) {
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block?.type === 'tool-call' && SCRIPT_TOOL_NAMES.has(block.name)) return true
    }
  }
  return false
}

function collectRemovedScriptCallIds(messages) {
  const ids = new Set()
  for (const message of messages) {
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block?.type === 'tool-call' && SCRIPT_TOOL_NAMES.has(block.name) && typeof block.id === 'string') {
        ids.add(block.id)
      }
    }
  }
  return ids
}

export function projectMessagesFromScriptRuns(messages, events = []) {
  if (!Array.isArray(messages) || messages.length === 0) return []
  if (!hasScriptToolCalls(messages)) return messages

  const dispatchesByParent = indexPtcDispatches(events)
  const removedScriptCallIds = collectRemovedScriptCallIds(messages)
  const projected = []

  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]

    if (message?.role === 'tool') {
      const callId = toolCallIdOf(message)
      if (callId !== undefined && removedScriptCallIds.has(callId)) continue
      projected.push(message)
      continue
    }

    if (message?.role !== 'assistant' || !Array.isArray(message.content)) {
      projected.push(message)
      continue
    }

    const hasScriptInMessage = message.content.some(
      block => block?.type === 'tool-call' && SCRIPT_TOOL_NAMES.has(block.name),
    )
    if (!hasScriptInMessage) {
      projected.push(message)
      continue
    }

    // Gather contiguous tool-result messages answering this assistant turn.
    const resultByCallId = new Map()
    let nextIndex = i + 1
    while (nextIndex < messages.length && messages[nextIndex]?.role === 'tool') {
      const toolMsg = messages[nextIndex]
      const callId = toolCallIdOf(toolMsg)
      if (callId !== undefined) resultByCallId.set(callId, toolMsg)
      nextIndex++
    }

    const nextContent = []
    const nextToolResults = []
    const notes = []

    for (const block of message.content) {
      if (block?.type !== 'tool-call') {
        nextContent.push(block)
        continue
      }

      if (block.name === 'run_code') {
        const dispatchMap = dispatchesByParent.get(block.id)
        const dispatches = dispatchMap ? [...dispatchMap.values()] : []
        const scriptResult = resultByCallId.get(block.id)

        if (dispatches.length > 0) {
          for (const dispatch of dispatches) {
            nextContent.push({
              type: 'tool-call',
              id: dispatch.subCallId,
              name: dispatch.name,
              arguments: serializeToolArguments(dispatch.arguments),
            })
            nextToolResults.push(createToolResultMessage({
              callId: dispatch.subCallId,
              content: dispatch.settled
                ? normalizeToolContent(dispatch.content)
                : [{ type: 'text', text: UNSETTLED_DISPATCH_TEXT }],
              isError: dispatch.settled ? Boolean(dispatch.isError) : true,
            }))
          }
        } else {
          const note = extractRunCodeNote(scriptResult)
          if (note !== '') notes.push({ type: 'text', text: note })
        }
        continue
      }

      if (block.name === 'wait_for_script') {
        const waitResult = resultByCallId.get(block.id)
        const note = extractWaitNote(waitResult)
        if (note !== '') notes.push({ type: 'text', text: note })
        continue
      }

      nextContent.push(block)
      const directResult = resultByCallId.get(block.id)
      if (directResult !== undefined) nextToolResults.push(directResult)
    }

    for (const note of notes) nextContent.push(note)

    if (hasSubstantiveContent(nextContent)) {
      projected.push({ ...message, content: nextContent })
      for (const toolMsg of nextToolResults) projected.push(toolMsg)
    }

    i = nextIndex - 1
  }

  return projected
}

export function projectScriptRunsAsDirectToolCalls(events) {
  const messages = extractMessagesFromEvents(events)
  return projectMessagesFromScriptRuns(messages, events)
}
