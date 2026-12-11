import { basename } from 'node:path'

export const MAX_TOOL_RESULT_BYTES = 32 * 1024 * 1024
export const AUTO_READ_MAX_BYTES = 16 * 1024 * 1024

const AUTO_READ_SLICE_LIMIT = 2000
const PATCH_HEADER_RE = /^\*\*\*\s+(?:Add File|Update File|Delete File|Move to):\s*(.+)$/gm

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

function textLines(content) {
  const text = textOf(content)
  if (!text) return []
  return text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
}

function extractImageBlocks(content) {
  if (!Array.isArray(content)) return []
  return content.filter(block => block && block.type === 'image')
}

function errorMessageOf(result) {
  if (typeof result?.error?.message === 'string' && result.error.message) return result.error.message
  if (typeof result?.error === 'string' && result.error) return result.error
  const text = textOf(result?.content)
  if (text) return text
  return 'Tool call failed'
}

function truncateLabel(value, maxChars = 40) {
  const clean = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  return clean.length > maxChars ? `${clean.slice(0, maxChars - 1)}…` : clean
}

function patchPathsFromInput(input) {
  if (typeof input !== 'string') return []
  const paths = []
  for (const match of input.matchAll(PATCH_HEADER_RE)) {
    const raw = match[1]?.trim()
    if (raw) paths.push(raw)
  }
  return [...new Set(paths)]
}

export function normalizeToolInput(toolName, rawInput) {
  if (toolName === 'apply_patch' && typeof rawInput === 'string') {
    return { toolArgs: { input: rawInput }, meta: {} }
  }
  if (toolName === 'read' && rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    const { lineNumbers, ...toolArgs } = rawInput
    return {
      toolArgs,
      meta: {
        lineNumbers: Boolean(lineNumbers),
        autoPaginate: toolArgs.offset === undefined && toolArgs.limit === undefined,
      },
    }
  }
  return { toolArgs: rawInput ?? {}, meta: {} }
}

export function callLabel(toolName, args) {
  if (!args || typeof args !== 'object') {
    return typeof args === 'string' ? truncateLabel(args, 40) : ''
  }
  if (toolName === 'read' || toolName === 'read_image' || toolName === 'write' || toolName === 'edit') {
    const filePath = args.path ?? args.file_path
    return typeof filePath === 'string' && filePath.trim() ? basename(filePath.trim()) : ''
  }
  if (toolName === 'apply_patch') {
    const paths = patchPathsFromInput(args.input)
    if (paths.length === 0) return ''
    const first = basename(paths[0])
    return paths.length === 1 ? first : `${first} (+${paths.length - 1})`
  }
  if (toolName === 'bash' || toolName === 'pwsh') {
    return truncateLabel(args.command ?? '', 40)
  }
  if (toolName === 'grep' || toolName === 'glob') {
    return truncateLabel(args.pattern ?? '', 40)
  }
  if (toolName === 'web_fetch') {
    return truncateLabel(args.url ?? '', 50)
  }
  if (toolName === 'web_search') {
    const query = Array.isArray(args.queries) ? args.queries[0] : args.query
    return truncateLabel(query ?? '', 40)
  }
  for (const key of ['path', 'file_path', 'url', 'query', 'pattern', 'command', 'name', 'bot', 'group', 'id']) {
    if (typeof args[key] === 'string' && args[key].trim()) return truncateLabel(args[key], 40)
  }
  return ''
}

function adaptReadResult(value, content, meta) {
  if (Array.isArray(value?.lines)) {
    return meta.lineNumbers
      ? value.lines.map(line => `${line.number}: ${line.text}`).join('\n')
      : value.lines.map(line => line.text).join('\n')
  }
  return textOf(content)
}

function adaptReadImageResult(rawArgs, value, imageBlocks) {
  if (imageBlocks.length > 0) {
    const block = imageBlocks[0]
    const filePath = value?.path ?? rawArgs?.file_path ?? rawArgs?.path
    return filePath && block.path === undefined ? { ...block, path: filePath } : block
  }
  if (value?.image && typeof value.image === 'object') {
    return {
      type: 'image',
      path: value.path ?? rawArgs?.file_path ?? rawArgs?.path ?? '',
      source: { type: 'attachment', ...value.image },
    }
  }
  return value ?? null
}

function adaptEditOrWriteResult(rawArgs, value, content) {
  const path = value?.path ?? rawArgs?.path ?? rawArgs?.file_path ?? ''
  return {
    ok: true,
    path,
    ...(value?.operation ? { operation: value.operation } : {}),
    summary: textOf(content) || 'Updated file.',
  }
}

function adaptApplyPatchResult(value, content) {
  const affectedPaths = Array.isArray(value?.affectedPaths) ? value.affectedPaths : []
  const operations = Array.isArray(value?.operations)
    ? value.operations.map(({ index, kind, path, destination, status, code, message }) => ({
        ...(index !== undefined ? { index } : {}),
        ...(kind !== undefined ? { kind } : {}),
        ...(path !== undefined ? { path } : {}),
        ...(destination ? { destination } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(code ? { code } : {}),
        ...(message ? { message } : {}),
      }))
    : []
  return {
    ok: true,
    affectedPaths,
    summary: textOf(content) || `Patched ${affectedPaths.length} file(s).`,
    operations,
  }
}

function adaptShellResult(value, content) {
  const kind = value?.kind
  if (kind === 'promoted') {
    return {
      exitCode: value.exitCode ?? null,
      output: typeof value.output === 'string' ? value.output : textOf(content),
      ...(value.signal ? { signal: value.signal } : {}),
      ...(value.timedOut ? { timedOut: true } : {}),
      ...(value.jobId ? { jobId: value.jobId } : {}),
      ...(value.cwd ? { cwd: value.cwd } : {}),
    }
  }
  if (kind === 'background') {
    return {
      exitCode: value.exitCode ?? null,
      output: textOf(content),
      ...(value.jobId ? { jobId: value.jobId } : {}),
      ...(value.cwd ? { cwd: value.cwd } : {}),
    }
  }
  const stdout = typeof value?.stdout === 'string'
    ? value.stdout
    : (typeof value?.stdout?.text === 'string' ? value.stdout.text : '')
  const stderr = typeof value?.stderr === 'string'
    ? value.stderr
    : (typeof value?.stderr?.text === 'string' ? value.stderr.text : '')
  const fallbackOutput = typeof value?.output === 'string' ? value.output : textOf(content)
  const combinedStdout = stdout || (stderr ? '' : fallbackOutput)
  return {
    exitCode: value?.exitCode ?? null,
    output: combinedStdout,
    ...(stderr ? { stderr } : {}),
    ...(value?.signal ? { signal: value.signal } : {}),
    ...(value?.timedOut ? { timedOut: true } : {}),
    ...(value?.jobId ? { jobId: value.jobId } : {}),
    ...(value?.cwd ? { cwd: value.cwd } : {}),
  }
}

function adaptGenericResult(value, content, imageBlocks) {
  if (imageBlocks.length > 0 && !isPlainObject(value) && !Array.isArray(value)) {
    return Array.isArray(content) && content.length > 1 ? content : imageBlocks[0]
  }
  if (isPlainObject(value) || Array.isArray(value)) return value
  const text = textOf(content)
  if (text) {
    const trimmed = text.trim()
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        const parsed = JSON.parse(trimmed)
        if (parsed !== null && typeof parsed === 'object') return parsed
      } catch { /* plain text that happens to look bracketed */ }
    }
    return text
  }
  return value === undefined ? '' : value
}

export function adaptToolResult(toolName, rawArgs, result, meta = {}) {
  if (result?.isError) {
    const err = new Error(errorMessageOf(result))
    err.toolName = toolName
    err.isToolError = true
    if (result?.error?.code !== undefined) err.code = result.error.code
    throw err
  }
  const value = result?.value
  const content = result?.content
  const imageBlocks = extractImageBlocks(content)
  const label = callLabel(toolName, rawArgs)

  if (toolName === 'read') {
    return { value: adaptReadResult(value, content, meta), isExecuteResult: false, imageBlocks, label }
  }
  if (toolName === 'read_image') {
    return { value: adaptReadImageResult(rawArgs, value, imageBlocks), isExecuteResult: false, imageBlocks, label }
  }
  if (toolName === 'edit' || toolName === 'write') {
    return { value: adaptEditOrWriteResult(rawArgs, value, content), isExecuteResult: false, imageBlocks, label }
  }
  if (toolName === 'apply_patch') {
    return { value: adaptApplyPatchResult(value, content), isExecuteResult: false, imageBlocks, label }
  }
  if (toolName === 'bash' || toolName === 'pwsh') {
    return { value: adaptShellResult(value, content), isExecuteResult: true, imageBlocks, label }
  }
  if (toolName === 'glob') {
    const paths = Array.isArray(value?.paths) ? value.paths : textLines(content)
    return { value: paths, isExecuteResult: false, imageBlocks, label }
  }
  if (toolName === 'grep') {
    const matches = Array.isArray(value?.matches) ? value.matches : textOf(content)
    return { value: matches, isExecuteResult: false, imageBlocks, label }
  }
  if (toolName === 'web_fetch') {
    return {
      value: {
        url: value?.url ?? rawArgs?.url ?? '',
        statusCode: value?.statusCode ?? 200,
        content: textOf(content) || value?.body?.content || '',
        truncated: Boolean(value?.truncated),
      },
      isExecuteResult: false,
      imageBlocks,
      label,
    }
  }
  if (toolName === 'web_search') {
    return {
      value: isPlainObject(value) ? value : textOf(content),
      isExecuteResult: false,
      imageBlocks,
      label,
    }
  }
  return {
    value: adaptGenericResult(value, content, imageBlocks),
    isExecuteResult: false,
    imageBlocks,
    label,
  }
}

export async function readAllSlices(invokeSingleRead, toolArgs, meta = {}) {
  const allLines = []
  let offset = 1
  let totalBytes = 0
  let lastResult = null

  while (true) {
    const sliceResult = await invokeSingleRead({ ...toolArgs, offset, limit: AUTO_READ_SLICE_LIMIT })
    if (sliceResult?.isError) return sliceResult
    const lines = sliceResult?.value?.lines
    if (!Array.isArray(lines)) return sliceResult
    lastResult = sliceResult

    for (const line of lines) {
      const renderedLine = meta.lineNumbers ? `${line.number}: ${line.text}` : String(line.text ?? '')
      totalBytes += Buffer.byteLength(renderedLine, 'utf8') + (allLines.length > 0 ? 1 : 0)
      if (totalBytes > AUTO_READ_MAX_BYTES) {
        const displayPath = sliceResult.value?.path ?? toolArgs?.path ?? toolArgs?.file_path ?? 'file'
        const limitMiB = Math.round(AUTO_READ_MAX_BYTES / (1024 * 1024))
        throw new Error(`File "${displayPath}" exceeds the ${limitMiB} MiB auto-read limit; read it in slices by specifying offset and limit.`)
      }
      allLines.push(line)
    }

    if (lines.length === 0) break
    const lastLineNumber = lines[lines.length - 1]?.number
    const totalLines = sliceResult.value?.totalLines
    if (typeof lastLineNumber !== 'number' || typeof totalLines !== 'number') break
    if (lastLineNumber >= totalLines || lastLineNumber < offset) break
    offset = lastLineNumber + 1
  }

  return {
    ...lastResult,
    value: {
      ...lastResult.value,
      offset: 1,
      lines: allLines,
      totalLines: lastResult.value?.totalLines ?? allLines.length,
    },
  }
}
