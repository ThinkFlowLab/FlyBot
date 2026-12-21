import { createHash } from 'node:crypto'

export const TOP_LEVEL_ONLY_TOOLS = new Set([
  // Interactive / cards
  'ask_user',
  'ask_user_question',
  'show_view',
  'request_secret',
  'request_connector',
  'browser_handoff',
  'computer_handoff',
  'group_relay',
  'mail_send',
  // Team / async / packs
  'message_bot',
  'post_to_group',
  'list_bots',
  'stop_bot',
  'create_bot',
  'update_bot',
  'create_group',
  'update_group',
  'delete_group',
  'delete_section',
  'group_goal',
  'group_task',
  'group_todo',
  'task_start',
  'task_send',
  'task_stop',
  'task_list',
  'task_read',
  'use_pack',
  'drop_pack',
  // Code mode itself
  'run_code',
  'wait_for_script',
])

export const DEFAULT_PROGRAM_TOOLS = new Set([
  'bash',
  'pwsh',
  'read',
  'read_image',
  'write',
  'edit',
  'apply_patch',
  'glob',
  'grep',
  'working_directory',
  'web_fetch',
  'web_search',
  'read_own_chat',
  'read_group_chat',
  'bot_remember',
  'bot_forget',
  'bot_recall',
  'remember',
  'forget',
  'recall',
  'document_render',
  'document_convert',
  'document_recalculate',
  'office_render',
])

export const ADAPTED_RETURN_TYPES = {
  read: 'string',
  read_image: "{ type: 'image'; path: string; source: { type: 'base64'; mediaType: string; data: string } }",
  write: '{ ok: boolean; path: string; operation: string; summary: string }',
  edit: '{ ok: boolean; path: string; summary: string }',
  apply_patch: '{ ok: boolean; affectedPaths: string[]; summary: string }',
  glob: 'string[]',
  grep: 'Array<{ path: string; lineNumber: number; line: string }>',
  bash: '{ exitCode: number | null; output: string; stderr?: string; signal?: string | null; timedOut?: boolean; jobId?: string; cwd?: string }',
  pwsh: '{ exitCode: number | null; output: string; stderr?: string; signal?: string | null; timedOut?: boolean; jobId?: string; cwd?: string }',
  web_fetch: '{ url: string; statusCode: number; content: string; truncated: boolean }',
  web_search: '{ content?: string; sources: Array<{ url: string; title?: string; snippet?: string }>; truncated: boolean }',
}

const MAIL_DATA_TOOLS = new Set(['mail_read', 'mail_search', 'mail_list'])
const EXTRA_DATA_TOOLS = new Set([
  'read_browser',
  'open_browser',
  'read_document',
  'list_connectors',
  'list_capabilities',
  'list_secrets',
])

const VALID_IDENT_RE = /^[A-Za-z_$][\w$]*$/
const MAX_DESC_CHARS = 220
const MAX_PARAM_DESC_CHARS = 120
const MAX_SCHEMA_DEPTH = 10

function toolNameOf(tool) {
  return typeof tool === 'string' ? tool : (typeof tool?.name === 'string' ? tool.name : '')
}

function cmpCodeUnit(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

export function safeIdent(raw) {
  const cleaned = String(raw ?? '').replace(/[^A-Za-z0-9_$]/g, '_')
  if (cleaned.length === 0) return '_'
  return /^[0-9]/.test(cleaned) ? `_${cleaned}` : cleaned
}

export function isProgramTool(tool, mode = 'script') {
  const name = toolNameOf(tool)
  if (!name || name === 'run_code' || name === 'wait_for_script') return false
  if (mode === 'off') return false
  if (mode === 'code-only') return true
  if (TOP_LEVEL_ONLY_TOOLS.has(name)) return false
  if (DEFAULT_PROGRAM_TOOLS.has(name)) return true
  if (name.startsWith('mcp__')) return true
  if (name.startsWith('browser_')) return true
  if (name.startsWith('office_') || name.startsWith('document_')) return true
  if (name.startsWith('computer_')) return true
  if (MAIL_DATA_TOOLS.has(name) || EXTRA_DATA_TOOLS.has(name)) return true
  if (
    tool && typeof tool === 'object' &&
    (tool.connector || tool.plugin || tool.source === 'connector' || tool.source === 'plugin' || tool.source === 'mcp')
  ) {
    return true
  }
  return false
}

export function isDirectTool(tool, mode = 'script', options = {}) {
  const name = toolNameOf(tool)
  if (!name) return false
  if (mode === 'off') return true
  if (name === 'run_code' || name === 'wait_for_script') return true
  if (mode === 'code-only') return false
  if (mode === 'script') return TOP_LEVEL_ONLY_TOOLS.has(name)
  if (mode === 'hybrid') {
    const foldMcp = options.foldMcpInHybrid ?? true
    if (foldMcp && name.startsWith('mcp__')) return false
    return true
  }
  return true
}

function rawPathForTool(toolName) {
  if (toolName.startsWith('mcp__')) {
    const rest = toolName.slice(5)
    const sep = rest.indexOf('__')
    if (sep > 0 && sep + 2 < rest.length) {
      return ['mcp', safeIdent(rest.slice(0, sep)), safeIdent(rest.slice(sep + 2))]
    }
    return ['mcp', safeIdent(rest)]
  }
  return [toolName]
}

export function buildBindings(tools, mode = 'script') {
  const selected = (Array.isArray(tools) ? tools : [])
    .filter(tool => isProgramTool(tool, mode))
    .slice()
    .sort((a, b) => cmpCodeUnit(toolNameOf(a), toolNameOf(b)))

  const usedDotPaths = new Set()
  const bindings = []

  for (const tool of selected) {
    const toolName = toolNameOf(tool)
    const basePath = rawPathForTool(toolName)
    let path = basePath.slice()
    let dotPath = path.join('.')
    if (usedDotPaths.has(dotPath)) {
      let suffix = 2
      const stem = path[path.length - 1]
      while (usedDotPaths.has(dotPath)) {
        path = [...basePath.slice(0, -1), `${stem}_${suffix}`]
        dotPath = path.join('.')
        suffix++
      }
    }
    usedDotPaths.add(dotPath)
    bindings.push({ path, toolName, dotPath })
  }

  bindings.sort((a, b) => cmpCodeUnit(a.dotPath, b.dotPath))
  return bindings
}

function resolveRef(ref, root) {
  if (typeof ref !== 'string' || !ref.startsWith('#/') || !root || typeof root !== 'object') return undefined
  const parts = ref.slice(2).split('/').map(seg => seg.replace(/~1/g, '/').replace(/~0/g, '~'))
  let cur = root
  for (const part of parts) {
    if (cur === null || typeof cur !== 'object' || !Object.hasOwn(cur, part)) return undefined
    cur = cur[part]
  }
  return cur && typeof cur === 'object' ? cur : undefined
}

function formatPropKey(key) {
  return VALID_IDENT_RE.test(key) ? key : JSON.stringify(key)
}

function formatLiteral(value) {
  if (value === null) return 'null'
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map(formatLiteral).join(', ')}]`
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value).map(([k, v]) => `${formatPropKey(k)}: ${formatLiteral(v)}`)
    return entries.length === 0 ? '{}' : `{ ${entries.join('; ')} }`
  }
  return 'unknown'
}

function dedupeTypes(list) {
  const out = []
  const seen = new Set()
  for (const item of list) {
    if (!item || seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  return out
}

function needsParensForArray(typeStr) {
  return typeStr.includes(' | ') || typeStr.includes(' & ')
}

function mapPrimitiveType(name) {
  if (name === 'integer') return 'number'
  if (name === 'string' || name === 'number' || name === 'boolean' || name === 'null') return name
  if (name === 'array') return 'unknown[]'
  if (name === 'object') return 'Record<string, unknown>'
  return 'unknown'
}

function convertSchema(schema, { mode, root, seen, stripNull, depth }) {
  if (depth > MAX_SCHEMA_DEPTH || !schema || typeof schema !== 'object') return 'unknown'
  if (seen.has(schema)) return 'unknown'

  const nextSeen = new Set(seen)
  nextSeen.add(schema)

  if (typeof schema.$ref === 'string') {
    const refKey = `$ref:${schema.$ref}`
    if (seen.has(refKey)) return 'unknown'
    const target = resolveRef(schema.$ref, root)
    if (!target) return 'unknown'
    nextSeen.add(refKey)
    return convertSchema(target, { mode, root, seen: nextSeen, stripNull, depth: depth + 1 })
  }

  if (Object.hasOwn(schema, 'const')) {
    return formatLiteral(schema.const)
  }

  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    let values = schema.enum
    if (stripNull) {
      const nonNull = values.filter(v => v !== null)
      if (nonNull.length > 0) values = nonNull
    }
    return dedupeTypes(values.map(formatLiteral)).join(' | ') || 'unknown'
  }

  const unionBranches = Array.isArray(schema.anyOf)
    ? schema.anyOf
    : (Array.isArray(schema.oneOf) ? schema.oneOf : null)
  if (unionBranches && unionBranches.length > 0) {
    let rendered = unionBranches.map(branch =>
      convertSchema(branch, { mode, root, seen: nextSeen, stripNull: false, depth: depth + 1 }),
    )
    if (stripNull) {
      const nonNull = rendered.filter(t => t !== 'null')
      if (nonNull.length > 0) rendered = nonNull
    }
    return dedupeTypes(rendered).join(' | ') || 'unknown'
  }

  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    const resolved = schema.allOf.map(branch =>
      typeof branch?.$ref === 'string' ? (resolveRef(branch.$ref, root) ?? branch) : branch,
    )
    const allObjects = resolved.every(b => b && typeof b === 'object' && (b.type === 'object' || b.properties))
    if (allObjects) {
      const mergedProps = {}
      const mergedRequired = new Set()
      for (const b of resolved) {
        if (b.properties && typeof b.properties === 'object') {
          Object.assign(mergedProps, b.properties)
        }
        if (Array.isArray(b.required)) {
          for (const req of b.required) mergedRequired.add(req)
        }
      }
      return convertObject(
        { type: 'object', properties: mergedProps, required: [...mergedRequired] },
        { mode, root, seen: nextSeen, depth: depth + 1 },
      )
    }
    const rendered = dedupeTypes(
      schema.allOf.map(branch =>
        convertSchema(branch, { mode, root, seen: nextSeen, stripNull: false, depth: depth + 1 }),
      ),
    )
    return rendered.join(' & ') || 'unknown'
  }

  if (Array.isArray(schema.type)) {
    let types = schema.type
    if (stripNull) {
      const nonNull = types.filter(t => t !== 'null')
      if (nonNull.length > 0) types = nonNull
    }
    const rendered = dedupeTypes(types.map(t => {
      if (t === 'object') return convertObject(schema, { mode, root, seen: nextSeen, depth: depth + 1 })
      if (t === 'array') return convertArray(schema, { mode, root, seen: nextSeen, depth: depth + 1 })
      return mapPrimitiveType(t)
    }))
    return rendered.join(' | ') || 'unknown'
  }

  if (schema.type === 'object' || (schema.type === undefined && schema.properties && typeof schema.properties === 'object')) {
    return convertObject(schema, { mode, root, seen: nextSeen, depth: depth + 1 })
  }

  if (schema.type === 'array' || (schema.type === undefined && (schema.items !== undefined || Array.isArray(schema.prefixItems)))) {
    return convertArray(schema, { mode, root, seen: nextSeen, depth: depth + 1 })
  }

  if (typeof schema.type === 'string') {
    return mapPrimitiveType(schema.type)
  }

  return 'unknown'
}

function convertArray(schema, { mode, root, seen, depth }) {
  if (Array.isArray(schema.prefixItems) && schema.prefixItems.length > 0) {
    const elems = schema.prefixItems.map(item =>
      convertSchema(item, { mode, root, seen, stripNull: false, depth: depth + 1 }),
    )
    return `[${elems.join(', ')}]`
  }
  if (Array.isArray(schema.items) && schema.items.length > 0) {
    const elems = schema.items.map(item =>
      convertSchema(item, { mode, root, seen, stripNull: false, depth: depth + 1 }),
    )
    return `[${elems.join(', ')}]`
  }
  if (schema.items && typeof schema.items === 'object') {
    const itemType = convertSchema(schema.items, { mode, root, seen, stripNull: false, depth: depth + 1 })
    return needsParensForArray(itemType) ? `Array<${itemType}>` : `${itemType}[]`
  }
  return 'unknown[]'
}

function sortPropertyEntries(props, required) {
  return Object.entries(props).sort(([a], [b]) => {
    const aReq = required.has(a) ? 0 : 1
    const bReq = required.has(b) ? 0 : 1
    return (aReq - bReq) || cmpCodeUnit(a, b)
  })
}

function convertObject(schema, { mode, root, seen, depth }) {
  const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : null
  const required = new Set(Array.isArray(schema.required) ? schema.required : [])
  const entries = props ? sortPropertyEntries(props, required) : []

  if (entries.length === 0) {
    if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
      const valType = convertSchema(schema.additionalProperties, { mode, root, seen, stripNull: false, depth: depth + 1 })
      return `Record<string, ${valType}>`
    }
    if (schema.additionalProperties === false) return '{}'
    return 'Record<string, unknown>'
  }

  const fields = entries.map(([key, propSchema]) => {
    const isRequired = required.has(key)
    const stripNull = mode === 'input' && !isRequired
    const propType = convertSchema(propSchema, { mode, root, seen, stripNull, depth: depth + 1 })
    return `${formatPropKey(key)}${isRequired ? '' : '?'}: ${propType}`
  })

  if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
    const valType = convertSchema(schema.additionalProperties, { mode, root, seen, stripNull: false, depth: depth + 1 })
    fields.push(`[key: string]: ${valType}`)
  }

  return `{ ${fields.join('; ')} }`
}

export function schemaToTs(schema, { mode = 'input', root = schema, seen = new Set() } = {}) {
  return convertSchema(schema, { mode, root, seen, stripNull: false, depth: 0 })
}

function truncateDescription(raw, maxChars = MAX_DESC_CHARS) {
  const text = String(raw ?? '').replace(/\s+/g, ' ').trim()
  if (text.length <= maxChars) return text

  const window = text.slice(0, maxChars)
  const minCut = Math.floor(maxChars * 0.45)

  // Prefer ending at a natural sentence boundary within the budget.
  let bestSentenceEnd = -1
  for (let i = window.length - 1; i >= minCut; i--) {
    const ch = window[i]
    if (ch === '。' || ch === '！' || ch === '？') {
      bestSentenceEnd = i + 1
      break
    }
    if ((ch === '.' || ch === '!' || ch === '?') && (i === window.length - 1 || window[i + 1] === ' ')) {
      bestSentenceEnd = i + 1
      break
    }
  }
  if (bestSentenceEnd > 0) return window.slice(0, bestSentenceEnd).trim()

  const lastSpace = window.lastIndexOf(' ', maxChars - 1)
  if (lastSpace >= minCut) return `${window.slice(0, lastSpace).trim()}…`
  return `${window.slice(0, maxChars - 1).trim()}…`
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const keys = Object.keys(value).sort(cmpCodeUnit)
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`
}

export function toolFingerprint(tool) {
  const canonical = stableStringify({
    name: toolNameOf(tool),
    description: typeof tool?.description === 'string' ? tool.description : '',
    parameters: tool?.parameters ?? null,
  })
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16)
}

function buildBindingTree(bindings, toolMap) {
  const root = new Map()
  for (const binding of bindings) {
    let cursor = root
    for (let i = 0; i < binding.path.length - 1; i++) {
      const seg = binding.path[i]
      if (!cursor.has(seg)) cursor.set(seg, new Map())
      cursor = cursor.get(seg)
    }
    const leaf = binding.path[binding.path.length - 1]
    cursor.set(leaf, { binding, tool: toolMap.get(binding.toolName) })
  }
  return root
}

const READ_LINE_NUMBERS_PROP = { type: 'boolean' }

export function adaptToolInputSchema(toolName, schema) {
  if (toolName !== 'read' || !schema || typeof schema !== 'object') return schema
  const hasProps = schema.properties && typeof schema.properties === 'object'
  const hasAllOf = Array.isArray(schema.allOf) && schema.allOf.length > 0
  if (!hasProps && !hasAllOf && schema.type !== 'object') return schema
  if (hasAllOf && !hasProps) {
    return {
      ...schema,
      allOf: [...schema.allOf, { type: 'object', properties: { lineNumbers: READ_LINE_NUMBERS_PROP } }],
    }
  }
  const props = hasProps ? schema.properties : {}
  if (Object.hasOwn(props, 'lineNumbers')) return schema
  return {
    ...schema,
    properties: {
      ...props,
      lineNumbers: READ_LINE_NUMBERS_PROP,
    },
  }
}

function renderMethodLines(leafName, tool, { indent, includeParamDocs, fingerprint }) {
  const lines = []
  const toolName = toolNameOf(tool)
  const params = adaptToolInputSchema(toolName, tool?.parameters)
  const returnType = ADAPTED_RETURN_TYPES[toolName] ?? 'unknown'

  if (includeParamDocs) {
    const desc = truncateDescription(tool?.description, MAX_DESC_CHARS)
    const fpTag = fingerprint ? ` [sha256:${fingerprint}]` : ''
    if (desc || fpTag) {
      lines.push(`${indent}// ${desc}${fpTag}`.trimEnd())
    }
    if (params?.properties && typeof params.properties === 'object') {
      const required = new Set(Array.isArray(params.required) ? params.required : [])
      for (const [propName, propSchema] of sortPropertyEntries(params.properties, required)) {
        if (!propSchema || typeof propSchema !== 'object') continue
        const propDesc = truncateDescription(propSchema.description, MAX_PARAM_DESC_CHARS)
        if (propDesc) {
          lines.push(`${indent}// - ${propName}: ${propDesc}`)
        }
      }
    }
  } else if (fingerprint) {
    lines.push(`${indent}// [sha256:${fingerprint}]`)
  }

  const key = formatPropKey(leafName)
  const hasRequired = Array.isArray(params?.required) && params.required.length > 0
  let argType = params ? schemaToTs(params, { mode: 'input', root: params }) : 'Record<string, unknown>'

  if (toolName === 'apply_patch') {
    const objSide = argType === 'unknown' || argType === 'Record<string, unknown>'
      ? '{ input: string }'
      : argType
    lines.push(`${indent}${key}(input: string | ${objSide}): Promise<${returnType}>;`)
  } else {
    if (argType === 'unknown') argType = 'Record<string, unknown>'
    const optMark = hasRequired ? '' : '?'
    lines.push(`${indent}${key}(input${optMark}: ${argType}): Promise<${returnType}>;`)
  }

  return lines
}

function renderTreeNodes(nodeMap, { indent, mode, foldMcpInHybrid, includeFingerprint, forceParamDocs }) {
  const lines = []
  for (const [key, entry] of nodeMap.entries()) {
    if (entry instanceof Map) {
      lines.push(`${indent}${formatPropKey(key)}: {`)
      lines.push(
        ...renderTreeNodes(entry, {
          indent: `${indent}  `,
          mode,
          foldMcpInHybrid,
          includeFingerprint,
          forceParamDocs,
        }),
      )
      lines.push(`${indent}};`)
    } else {
      const { tool } = entry
      const isDirectInHybrid = mode === 'hybrid' && isDirectTool(tool, mode, { foldMcpInHybrid })
      const includeParamDocs = forceParamDocs || !isDirectInHybrid
      const fingerprint = includeFingerprint ? toolFingerprint(tool) : undefined
      lines.push(...renderMethodLines(key, tool, { indent, includeParamDocs, fingerprint }))
    }
  }
  return lines
}

function buildGuidance(mode) {
  const modeNote = mode === 'hybrid'
    ? 'Use native tools directly for a single simple call; use run_code for multi-step work, batching, filtering, and all folded MCP tools.'
    : 'Call programmatic tools through run_code instead of issuing repeated turn-by-turn calls.'
  return [
    `Run JavaScript via run_code to combine reads, edits, searches, and verification in one turn. ${modeNote}`,
    '- Invoke tools with `await tools.<path>(input)` (for MCP tools, `await tools.mcp.<server>.<tool>(input)`). Run independent read-only calls concurrently with `Promise.all([...])`.',
    '- Pass multiline text, files, or patches without JSON escaping via `// @input: <name> <<\'TAG\'` heredoc blocks (leading or inline) and read them from `inputs.<name>`.',
    '- Emit output with `text(str)` / `image(img)` or stream progress with `notify(str)`. Output is budgeted to 64 KiB (overflow is saved to a log file pointer), so filter and summarize in code instead of dumping raw payloads.',
    '- For long-running scripts, add a leading `// @script: {"startInBackground": true}` directive and collect results later with `wait_for_script`.',
  ].join('\n')
}

export function renderScriptSdk(tools, { mode = 'script', includeGuidance = true, foldMcpInHybrid = true } = {}) {
  if (mode === 'off') return ''
  const list = Array.isArray(tools) ? tools : []
  const bindings = buildBindings(list, mode)
  const toolMap = new Map(list.map(tool => [toolNameOf(tool), tool]))

  const parts = []
  if (includeGuidance) parts.push(buildGuidance(mode))

  if (bindings.length > 0) {
    const tree = buildBindingTree(bindings, toolMap)
    const bodyLines = renderTreeNodes(tree, {
      indent: '  ',
      mode,
      foldMcpInHybrid,
      includeFingerprint: false,
      forceParamDocs: false,
    })
    parts.push(`\`\`\`ts\ndeclare const tools: {\n${bodyLines.join('\n')}\n};\n\`\`\``)
  }

  return parts.join('\n\n')
}

export function renderDeltaBindings(newTools, mode = 'script') {
  if (mode === 'off') return ''
  const list = Array.isArray(newTools) ? newTools : []
  const bindings = buildBindings(list, mode)
  if (bindings.length === 0) return ''

  const toolMap = new Map(list.map(tool => [toolNameOf(tool), tool]))
  const tree = buildBindingTree(bindings, toolMap)
  const bodyLines = renderTreeNodes(tree, {
    indent: '  ',
    mode,
    foldMcpInHybrid: true,
    includeFingerprint: true,
    forceParamDocs: true,
  })
  return `Script tools loaded:\n\`\`\`ts\ndeclare const tools: {\n${bodyLines.join('\n')}\n};\n\`\`\``
}
