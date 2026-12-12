export const MAX_SCRIPT_TEXT_BYTES = 1024 * 1024

const IDENT_RE = /^[A-Za-z_$][\w$]*$/
const SCRIPT_DIRECTIVE_DETECT_RE = /^[ \t]*\/\/\s*@script\b/
const SCRIPT_DIRECTIVE_PARSE_RE = /^[ \t]*\/\/\s*@script:\s*(.+)$/
const INPUT_DIRECTIVE_DETECT_RE = /^[ \t]*\/\/\s*@input\b/
const INPUT_DIRECTIVE_PARSE_RE = /^[ \t]*\/\/\s*@input:\s*([^\s]+)\s+<<'([^'\n]+)'[ \t]*$/

const ALLOWED_CONTROL_KEYS = new Set(['startInBackground'])
const FORBIDDEN_INPUT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export class ScriptCallError extends Error {
  constructor(message, lineOrOptions) {
    const line = typeof lineOrOptions === 'number'
      ? lineOrOptions
      : (lineOrOptions && typeof lineOrOptions.line === 'number' ? lineOrOptions.line : undefined)
    super(line !== undefined ? `Line ${line}: ${message}` : message)
    this.name = 'ScriptCallError'
    if (line !== undefined) this.line = line
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function parseControlDirective(lineText, lineNumber) {
  const match = SCRIPT_DIRECTIVE_PARSE_RE.exec(lineText)
  if (!match) {
    throw new ScriptCallError('Malformed @script directive; expected "// @script: <json>"', lineNumber)
  }
  let parsed
  try {
    parsed = JSON.parse(match[1])
  } catch (error) {
    throw new ScriptCallError(`Invalid JSON in @script directive: ${error.message}`, lineNumber)
  }
  if (!isPlainObject(parsed)) {
    throw new ScriptCallError('@script directive must be a plain JSON object', lineNumber)
  }
  const control = {}
  for (const [key, value] of Object.entries(parsed)) {
    if (!ALLOWED_CONTROL_KEYS.has(key)) {
      throw new ScriptCallError(`Unknown @script option "${key}"`, lineNumber)
    }
    if (key === 'startInBackground') {
      if (value !== true) {
        throw new ScriptCallError('@script option "startInBackground" must be true', lineNumber)
      }
      control.startInBackground = true
    }
  }
  return control
}

function parseInputOpener(lineText, lineNumber) {
  const match = INPUT_DIRECTIVE_PARSE_RE.exec(lineText)
  if (!match) {
    throw new ScriptCallError('Malformed @input directive; expected "// @input: <name> <<\'<TAG>\'"', lineNumber)
  }
  const [, name, tag] = match
  if (!IDENT_RE.test(name) || FORBIDDEN_INPUT_KEYS.has(name)) {
    throw new ScriptCallError(`Invalid @input identifier "${name}"`, lineNumber)
  }
  if (tag.trim().length === 0) {
    throw new ScriptCallError(`@input "${name}" closing tag must not be empty`, lineNumber)
  }
  return { name, tag }
}

function extractHeredocBlock(lines, startIndex, { name, tag, rejectNestedOpener, baseOffset = 0 }) {
  const openerLine = baseOffset + startIndex + 1
  for (let i = startIndex + 1; i < lines.length; i++) {
    const current = lines[i]
    if (current === tag) {
      // lines.slice(startIndex + 1, i).join('\n') strips only the single '\n'
      // preceding the closing tag line: immediately closed -> "", blank line before
      // tag -> trailing '\n' preserved.
      return {
        value: lines.slice(startIndex + 1, i).join('\n'),
        closeIndex: i,
      }
    }
    if (rejectNestedOpener && INPUT_DIRECTIVE_DETECT_RE.test(current)) {
      throw new ScriptCallError(`Nested @input directive before closing tag "${tag}" for "${name}"`, baseOffset + i + 1)
    }
  }
  throw new ScriptCallError(`Unterminated @input "${name}"; expected closing tag "${tag}"`, openerLine)
}

export function parseScriptCall(rawCode, explicitInputs) {
  if (typeof rawCode !== 'string') {
    throw new ScriptCallError('Script code must be a string')
  }
  if (Buffer.byteLength(rawCode, 'utf8') > MAX_SCRIPT_TEXT_BYTES) {
    throw new ScriptCallError(`Script exceeds maximum size of ${MAX_SCRIPT_TEXT_BYTES} bytes`)
  }

  const normalized = rawCode.replace(/\r\n/g, '\n')
  const rawLines = normalized.split('\n')

  let control = {}
  let seenScriptDirective = false
  const inputs = {}
  const tags = new Set()
  const interleavedInputs = []

  // Phase 1: parse optional leading directives (skipping blank lines).
  let index = 0
  while (index < rawLines.length) {
    const lineText = rawLines[index]
    if (lineText.trim() === '') {
      index++
      continue
    }
    if (SCRIPT_DIRECTIVE_DETECT_RE.test(lineText)) {
      if (seenScriptDirective) {
        throw new ScriptCallError('Duplicate @script directive; at most one is allowed per script', index + 1)
      }
      control = parseControlDirective(lineText, index + 1)
      seenScriptDirective = true
      index++
      continue
    }
    if (INPUT_DIRECTIVE_DETECT_RE.test(lineText)) {
      const opener = parseInputOpener(lineText, index + 1)
      if (Object.hasOwn(inputs, opener.name)) {
        throw new ScriptCallError(`Duplicate @input name "${opener.name}"`, index + 1)
      }
      const { value, closeIndex } = extractHeredocBlock(rawLines, index, {
        ...opener,
        rejectNestedOpener: false,
        baseOffset: 0,
      })
      inputs[opener.name] = value
      tags.add(opener.tag)
      index = closeIndex + 1
      continue
    }
    break
  }

  const lineOffset = index
  const bodyLines = rawLines.slice(lineOffset)

  // Phase 2: scan program body for interleaved @input blocks while preserving exact JS line numbers.
  const outputLines = []
  let bodyIdx = 0
  while (bodyIdx < bodyLines.length) {
    const lineText = bodyLines[bodyIdx]
    const rawLineNumber = lineOffset + bodyIdx + 1
    if (SCRIPT_DIRECTIVE_DETECT_RE.test(lineText)) {
      throw new ScriptCallError('@script directive must appear before program code', rawLineNumber)
    }
    if (INPUT_DIRECTIVE_DETECT_RE.test(lineText)) {
      const opener = parseInputOpener(lineText, rawLineNumber)
      if (Object.hasOwn(inputs, opener.name)) {
        throw new ScriptCallError(`Duplicate @input name "${opener.name}"`, rawLineNumber)
      }
      const { value, closeIndex } = extractHeredocBlock(bodyLines, bodyIdx, {
        ...opener,
        rejectNestedOpener: true,
        baseOffset: lineOffset,
      })
      inputs[opener.name] = value
      tags.add(opener.tag)
      interleavedInputs.push(opener.name)
      // Blank every line from opener through closing tag so the replaced span
      // contributes the exact same newline count and keeps later JS line numbers unchanged.
      const spanLines = closeIndex - bodyIdx + 1
      for (let k = 0; k < spanLines; k++) outputLines.push('')
      bodyIdx = closeIndex + 1
      continue
    }
    outputLines.push(lineText)
    bodyIdx++
  }

  // Phase 3: tag-collision guard on extracted JS body.
  if (tags.size > 0) {
    for (let i = 0; i < outputLines.length; i++) {
      if (tags.has(outputLines[i])) {
        throw new ScriptCallError(
          `Program body contains line matching @input closing tag "${outputLines[i]}"`,
          lineOffset + i + 1,
        )
      }
    }
  }

  // Phase 4: validate and merge explicitInputs.
  if (explicitInputs !== undefined) {
    if (!isPlainObject(explicitInputs)) {
      throw new ScriptCallError('inputs must be a plain object of strings')
    }
    for (const [key, value] of Object.entries(explicitInputs)) {
      if (FORBIDDEN_INPUT_KEYS.has(key)) {
        throw new ScriptCallError(`Invalid input name "${key}"`)
      }
      if (typeof value !== 'string') {
        throw new ScriptCallError(`Input "${key}" must be a string`)
      }
      if (Object.hasOwn(inputs, key)) {
        throw new ScriptCallError(`Duplicate input "${key}" defined in both inputs and @input directive`)
      }
      inputs[key] = value
    }
  }

  const code = outputLines.join('\n')
  if (code.trim().length === 0) {
    throw new ScriptCallError('Script body is empty')
  }

  const statementAt = line => {
    if (!Number.isInteger(line) || line < 1 || line > outputLines.length) return undefined
    return outputLines[line - 1].trim()
  }

  return {
    code,
    inputs,
    control,
    lineOffset,
    interleavedInputs,
    statementAt,
  }
}
