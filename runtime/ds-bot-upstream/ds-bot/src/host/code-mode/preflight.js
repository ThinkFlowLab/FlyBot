import * as acorn from 'acorn'
import { TOP_LEVEL_ONLY_TOOLS, adaptToolInputSchema, safeIdent } from './sdk-gen.js'

const MAX_DIAGNOSTICS = 8
const CLOSING_LINE = 'The script did not run; no tool was called.'

const MODULE_SYNTAX_RE = /\b(import|export)\b/i
const ACORN_LOC_SUFFIX_RE = /\s*\(\d+:\d+\)\s*$/

function normalizeBindings(bindings) {
  const map = new Map()
  if (!bindings) return map
  if (bindings instanceof Map) {
    for (const [key, value] of bindings.entries()) {
      map.set(value?.dotPath ?? key, value)
    }
    return map
  }
  for (const binding of bindings) {
    if (binding && typeof binding.dotPath === 'string') {
      map.set(binding.dotPath, binding)
    }
  }
  return map
}

function normalizeToolSchemas(toolSchemas) {
  const map = new Map()
  if (!toolSchemas) return map
  if (toolSchemas instanceof Map) {
    for (const [name, entry] of toolSchemas.entries()) {
      map.set(name, entry?.parameters ?? entry)
    }
    return map
  }
  if (Array.isArray(toolSchemas)) {
    for (const tool of toolSchemas) {
      if (tool && typeof tool.name === 'string') {
        map.set(tool.name, tool.parameters ?? tool)
      }
    }
    return map
  }
  if (typeof toolSchemas === 'object') {
    for (const [name, entry] of Object.entries(toolSchemas)) {
      map.set(name, entry?.parameters ?? entry)
    }
  }
  return map
}

function normalizeTopLevelTools(topLevelTools) {
  if (!topLevelTools) return TOP_LEVEL_ONLY_TOOLS
  if (topLevelTools instanceof Set) return topLevelTools
  if (Array.isArray(topLevelTools)) return new Set(topLevelTools)
  return TOP_LEVEL_ONLY_TOOLS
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

function resolveSchemaNode(schema, root, seen = new Set()) {
  if (!schema || typeof schema !== 'object' || seen.has(schema)) return schema
  if (typeof schema.$ref === 'string') {
    const next = new Set(seen)
    next.add(schema)
    const target = resolveRef(schema.$ref, root)
    return target ? resolveSchemaNode(target, root, next) : schema
  }
  return schema
}

function effectiveObjectSchema(schema, root) {
  const base = resolveSchemaNode(schema, root)
  if (!base || typeof base !== 'object') return null
  if (!Array.isArray(base.allOf) || base.allOf.length === 0) return base

  const properties = { ...base.properties }
  const required = new Set(Array.isArray(base.required) ? base.required : [])
  let additionalProperties = base.additionalProperties

  for (const branch of base.allOf) {
    const resolved = effectiveObjectSchema(branch, root)
    if (!resolved) continue
    if (resolved.properties && typeof resolved.properties === 'object') {
      Object.assign(properties, resolved.properties)
    }
    if (Array.isArray(resolved.required)) {
      for (const key of resolved.required) required.add(key)
    }
    if (resolved.additionalProperties === false) additionalProperties = false
  }

  return {
    ...base,
    type: base.type ?? 'object',
    properties,
    required: [...required],
    ...(additionalProperties === undefined ? {} : { additionalProperties }),
  }
}

function collectAllowedTypes(schema, root, seen = new Set()) {
  const node = resolveSchemaNode(schema, root, seen)
  if (!node || typeof node !== 'object' || seen.has(node)) return null
  const nextSeen = new Set(seen)
  nextSeen.add(node)

  if (Object.hasOwn(node, 'const')) {
    return new Set([classifyJsValue(node.const)])
  }

  if (Array.isArray(node.enum) && node.enum.length > 0) {
    return new Set(node.enum.map(classifyJsValue))
  }

  const branches = Array.isArray(node.anyOf)
    ? node.anyOf
    : (Array.isArray(node.oneOf) ? node.oneOf : null)
  if (branches && branches.length > 0) {
    const combined = new Set()
    for (const branch of branches) {
      const sub = collectAllowedTypes(branch, root, nextSeen)
      if (!sub) return null
      for (const t of sub) combined.add(t)
    }
    return combined
  }

  if (Array.isArray(node.type)) {
    return new Set(node.type.filter(t => typeof t === 'string'))
  }
  if (typeof node.type === 'string') {
    return new Set([node.type])
  }
  if (node.properties && typeof node.properties === 'object') {
    return new Set(['object'])
  }
  if (node.items !== undefined || Array.isArray(node.prefixItems)) {
    return new Set(['array'])
  }
  return null
}

function classifyJsValue(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number'
  return typeof value
}

function extractStaticLiteral(node) {
  if (!node) return null
  if (node.type === 'Literal') {
    if (node.regex) return null
    return {
      kind: classifyJsValue(node.value),
      value: node.value,
    }
  }
  if (
    node.type === 'UnaryExpression' &&
    (node.operator === '-' || node.operator === '+') &&
    node.argument?.type === 'Literal' &&
    typeof node.argument.value === 'number'
  ) {
    const num = node.operator === '-' ? -node.argument.value : +node.argument.value
    return { kind: classifyJsValue(num), value: num }
  }
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return { kind: 'string', value: node.quasis[0]?.value?.cooked ?? '' }
  }
  if (node.type === 'ArrayExpression') {
    return { kind: 'array' }
  }
  if (node.type === 'ObjectExpression') {
    return { kind: 'object' }
  }
  return null
}

function literalMatchesTypes(literal, allowedTypes) {
  if (allowedTypes.has(literal.kind)) return true
  if (literal.kind === 'integer' && allowedTypes.has('number')) return true
  return false
}

function formatExpectedTypes(allowedTypes) {
  return [...allowedTypes].sort().join(' | ')
}

function matchUnloadedPack(segments, dotPath, unloadedPacks) {
  if (!Array.isArray(unloadedPacks) || unloadedPacks.length === 0) return null
  for (const entry of unloadedPacks) {
    if (!entry || typeof entry !== 'object') continue
    const packName = entry.packName ?? entry.name
    if (!packName) continue

    if (typeof entry.serverName === 'string' && entry.serverName.length > 0) {
      if (
        segments[0] === 'mcp' &&
        segments.length >= 2 &&
        (segments[1] === entry.serverName || segments[1] === safeIdent(entry.serverName))
      ) {
        return packName
      }
    }

    if (typeof entry.prefix === 'string' && entry.prefix.length > 0) {
      const prefix = entry.prefix
      if (prefix.startsWith('mcp__')) {
        const rest = prefix.slice(5)
        const server = rest.endsWith('__') ? rest.slice(0, -2) : rest.split('__')[0]
        if (
          server &&
          segments[0] === 'mcp' &&
          segments.length >= 2 &&
          (segments[1] === server || segments[1] === safeIdent(server))
        ) {
          return packName
        }
      } else if (prefix.includes('.')) {
        const trimmed = prefix.endsWith('.') ? prefix.slice(0, -1) : prefix
        if (dotPath === trimmed || dotPath.startsWith(`${trimmed}.`)) {
          return packName
        }
      } else if (segments.length === 1 && segments[0].startsWith(prefix)) {
        return packName
      }
    }
  }
  return null
}

function extractToolsChain(callee) {
  const segments = []
  let cur = callee?.type === 'ChainExpression' ? callee.expression : callee
  while (cur && cur.type === 'MemberExpression') {
    if (cur.computed) {
      if (cur.property?.type === 'Literal' && typeof cur.property.value === 'string') {
        segments.unshift(cur.property.value)
      } else {
        return null
      }
    } else if (cur.property?.type === 'Identifier') {
      segments.unshift(cur.property.name)
    } else {
      return null
    }
    cur = cur.object?.type === 'ChainExpression' ? cur.object.expression : cur.object
  }
  if (cur && cur.type === 'Identifier' && cur.name === 'tools' && segments.length > 0) {
    return segments
  }
  return null
}

function collectPatternNames(pattern, names) {
  if (!pattern || typeof pattern !== 'object') return
  switch (pattern.type) {
    case 'Identifier':
      names.add(pattern.name)
      break
    case 'AssignmentPattern':
      collectPatternNames(pattern.left, names)
      break
    case 'RestElement':
      collectPatternNames(pattern.argument, names)
      break
    case 'ArrayPattern':
      for (const elem of pattern.elements) {
        if (elem) collectPatternNames(elem, names)
      }
      break
    case 'ObjectPattern':
      for (const prop of pattern.properties) {
        if (prop.type === 'RestElement') collectPatternNames(prop.argument, names)
        else if (prop.type === 'Property') collectPatternNames(prop.value, names)
      }
      break
    default:
      break
  }
}

function collectHoistedVars(node, names) {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const item of node) collectHoistedVars(item, names)
    return
  }
  if (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression' ||
    node.type === 'StaticBlock'
  ) {
    return
  }
  if (node.type === 'VariableDeclaration' && node.kind === 'var') {
    for (const decl of node.declarations) collectPatternNames(decl.id, names)
    return
  }
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end') continue
    const child = node[key]
    if (child && typeof child === 'object') collectHoistedVars(child, names)
  }
}

function collectBlockDeclaredNames(statements, names) {
  if (!Array.isArray(statements)) return
  for (const stmt of statements) {
    if (!stmt || typeof stmt !== 'object') continue
    if (stmt.type === 'VariableDeclaration' && stmt.kind !== 'var') {
      for (const decl of stmt.declarations) collectPatternNames(decl.id, names)
    } else if (stmt.type === 'FunctionDeclaration' && stmt.id) {
      names.add(stmt.id.name)
    } else if (stmt.type === 'ClassDeclaration' && stmt.id) {
      names.add(stmt.id.name)
    }
  }
}

function formatDiagnostics(diagnostics) {
  const lines = ['Script preflight failed:']
  for (const d of diagnostics) {
    lines.push(`- Line ${d.line}:${d.column}: ${d.message}`)
    if (d.lineText) {
      lines.push(`  > ${d.lineText}`)
    }
  }
  lines.push(CLOSING_LINE)
  return lines.join('\n')
}

export function preflightScript({
  code,
  bindings = [],
  toolSchemas,
  topLevelTools,
  unloadedPacks = [],
} = {}) {
  const source = typeof code === 'string' ? code : ''
  const lines = source.replace(/\r\n/g, '\n').split('\n')

  const makeDiagnostic = (loc, message) => {
    const line = loc?.line ?? 1
    const column = (loc?.column ?? 0) + 1
    const lineText = (lines[line - 1] ?? '').trim()
    return { line, column, message, lineText }
  }

  let ast
  try {
    ast = acorn.parse(source, {
      ecmaVersion: 'latest',
      sourceType: 'script',
      allowAwaitOutsideFunction: true,
      allowReturnOutsideFunction: true,
      locations: true,
    })
  } catch (error) {
    const rawMsg = String(error?.message ?? 'Syntax error').replace(ACORN_LOC_SUFFIX_RE, '').trim()
    const diagMsg = MODULE_SYNTAX_RE.test(rawMsg)
      ? 'Module import/export syntax is not available in run_code scripts; use declared tools.* bindings instead.'
      : rawMsg
    const diagnostics = [makeDiagnostic(error?.loc, diagMsg)]
    return {
      ok: false,
      diagnostics,
      message: formatDiagnostics(diagnostics),
    }
  }

  const bindingMap = normalizeBindings(bindings)
  const schemaMap = normalizeToolSchemas(toolSchemas)
  const topLevelSet = normalizeTopLevelTools(topLevelTools)

  const diagnostics = []
  const calls = []

  function validateBoundCall(node, binding, dotPath) {
    const rawSchema = schemaMap.get(binding.toolName)
    if (!rawSchema || typeof rawSchema !== 'object') return

    const baseSchema = effectiveObjectSchema(rawSchema, rawSchema)
    if (!baseSchema) return
    const schema = adaptToolInputSchema(binding.toolName, baseSchema)

    const required = Array.isArray(schema.required) ? schema.required : []
    const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : {}

    if (node.arguments.length === 0) {
      for (const reqKey of required) {
        diagnostics.push(
          makeDiagnostic(node.loc?.start, `tools.${dotPath} is missing required property "${reqKey}".`),
        )
      }
      return
    }

    const arg0 = node.arguments[0]

    // apply_patch accepts a bare string (or inputs.* expression) in addition to an object payload.
    if (binding.toolName === 'apply_patch' && node.arguments.length === 1 && arg0.type !== 'ObjectExpression') {
      const lit = extractStaticLiteral(arg0)
      if (lit && lit.kind !== 'string') {
        diagnostics.push(
          makeDiagnostic(arg0.loc?.start, `tools.${dotPath} expects string or object, got ${lit.kind}.`),
        )
      }
      return
    }

    if (arg0.type !== 'ObjectExpression') return

    // Skip static object contract validation when spreads or computed keys are present.
    for (const prop of arg0.properties) {
      if (prop.type === 'SpreadElement' || prop.computed) return
    }

    const propNodes = new Map()
    for (const prop of arg0.properties) {
      let keyName
      if (prop.key.type === 'Identifier') keyName = prop.key.name
      else if (prop.key.type === 'Literal') keyName = String(prop.key.value)
      else return
      propNodes.set(keyName, prop)
    }

    for (const reqKey of required) {
      if (!propNodes.has(reqKey)) {
        diagnostics.push(
          makeDiagnostic(arg0.loc?.start, `tools.${dotPath} is missing required property "${reqKey}".`),
        )
      }
    }

    if (schema.additionalProperties === false) {
      for (const [keyName, propNode] of propNodes.entries()) {
        if (!Object.hasOwn(props, keyName)) {
          diagnostics.push(
            makeDiagnostic(propNode.key.loc?.start, `tools.${dotPath} does not accept unknown property "${keyName}".`),
          )
        }
      }
    }

    for (const [keyName, propNode] of propNodes.entries()) {
      if (!Object.hasOwn(props, keyName)) continue
      const literal = extractStaticLiteral(propNode.value)
      if (!literal) continue
      const allowedTypes = collectAllowedTypes(props[keyName], rawSchema)
      if (!allowedTypes || allowedTypes.size === 0) continue
      if (!literalMatchesTypes(literal, allowedTypes)) {
        diagnostics.push(
          makeDiagnostic(
            propNode.value.loc?.start,
            `tools.${dotPath} property "${keyName}" expects ${formatExpectedTypes(allowedTypes)}, got ${literal.kind}.`,
          ),
        )
      }
    }
  }

  function walkChildren(node, toolsShadowed) {
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'start' || key === 'end' || key === 'type') continue
      const child = node[key]
      if (Array.isArray(child)) {
        for (const item of child) {
          if (item && typeof item.type === 'string') walk(item, toolsShadowed)
        }
      } else if (child && typeof child.type === 'string') {
        walk(child, toolsShadowed)
      }
    }
  }

  function walk(node, toolsShadowed) {
    if (!node || typeof node.type !== 'string') return

    switch (node.type) {
      case 'Program': {
        const declared = new Set()
        collectBlockDeclaredNames(node.body, declared)
        collectHoistedVars(node.body, declared)
        const shadowed = toolsShadowed || declared.has('tools')
        for (const stmt of node.body) walk(stmt, shadowed)
        return
      }

      case 'BlockStatement': {
        const declared = new Set()
        collectBlockDeclaredNames(node.body, declared)
        const shadowed = toolsShadowed || declared.has('tools')
        for (const stmt of node.body) walk(stmt, shadowed)
        return
      }

      case 'SwitchStatement': {
        walk(node.discriminant, toolsShadowed)
        const declared = new Set()
        for (const c of node.cases) collectBlockDeclaredNames(c.consequent, declared)
        const shadowed = toolsShadowed || declared.has('tools')
        for (const c of node.cases) {
          if (c.test) walk(c.test, shadowed)
          for (const stmt of c.consequent) walk(stmt, shadowed)
        }
        return
      }

      case 'ForStatement': {
        const declared = new Set()
        if (node.init?.type === 'VariableDeclaration' && node.init.kind !== 'var') {
          for (const decl of node.init.declarations) collectPatternNames(decl.id, declared)
        }
        const shadowed = toolsShadowed || declared.has('tools')
        if (node.init) walk(node.init, shadowed)
        if (node.test) walk(node.test, shadowed)
        if (node.update) walk(node.update, shadowed)
        if (node.body) walk(node.body, shadowed)
        return
      }

      case 'ForInStatement':
      case 'ForOfStatement': {
        const declared = new Set()
        if (node.left?.type === 'VariableDeclaration' && node.left.kind !== 'var') {
          for (const decl of node.left.declarations) collectPatternNames(decl.id, declared)
        }
        const shadowed = toolsShadowed || declared.has('tools')
        walk(node.right, toolsShadowed)
        walk(node.left, shadowed)
        walk(node.body, shadowed)
        return
      }

      case 'CatchClause': {
        const declared = new Set()
        if (node.param) collectPatternNames(node.param, declared)
        const shadowed = toolsShadowed || declared.has('tools')
        if (node.body) walk(node.body, shadowed)
        return
      }

      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression': {
        const declared = new Set()
        if (node.type === 'FunctionExpression' && node.id) declared.add(node.id.name)
        for (const param of node.params) collectPatternNames(param, declared)
        if (node.body?.type === 'BlockStatement') {
          collectBlockDeclaredNames(node.body.body, declared)
          collectHoistedVars(node.body.body, declared)
        }
        const shadowed = toolsShadowed || declared.has('tools')
        for (const param of node.params) walk(param, shadowed)
        walk(node.body, shadowed)
        return
      }

      case 'ClassExpression': {
        const shadowed = toolsShadowed || node.id?.name === 'tools'
        if (node.superClass) walk(node.superClass, toolsShadowed)
        walk(node.body, shadowed)
        return
      }

      case 'ImportExpression': {
        diagnostics.push(
          makeDiagnostic(
            node.loc?.start,
            'Module import() syntax is not available in run_code scripts; use declared tools.* bindings instead.',
          ),
        )
        walkChildren(node, toolsShadowed)
        return
      }

      case 'CallExpression': {
        if (!toolsShadowed) {
          const segments = extractToolsChain(node.callee)
          if (segments) {
            const dotPath = segments.join('.')
            const binding = bindingMap.get(dotPath)
            if (!binding) {
              if (segments.length === 1 && topLevelSet.has(segments[0])) {
                diagnostics.push(
                  makeDiagnostic(
                    node.callee.loc?.start,
                    `tools.${segments[0]} is a top-level tool; call ${segments[0]} directly outside run_code.`,
                  ),
                )
              } else {
                const packName = matchUnloadedPack(segments, dotPath, unloadedPacks)
                if (packName) {
                  diagnostics.push(
                    makeDiagnostic(
                      node.callee.loc?.start,
                      `tools.${dotPath} belongs to unloaded feature pack "${packName}"; call use_pack({ name: "${packName}" }) first.`,
                    ),
                  )
                } else {
                  diagnostics.push(
                    makeDiagnostic(
                      node.callee.loc?.start,
                      `Unknown tool binding tools.${dotPath}. Check the declared tools reference.`,
                    ),
                  )
                }
              }
            } else {
              const loc = node.callee.loc?.start
              calls.push({
                toolName: binding.toolName,
                dotPath,
                line: loc?.line ?? 1,
                column: (loc?.column ?? 0) + 1,
              })
              validateBoundCall(node, binding, dotPath)
            }
          }
        }
        // Always walk arguments (and callee for nested expressions) to catch inner tools.* calls.
        walkChildren(node, toolsShadowed)
        return
      }

      default:
        walkChildren(node, toolsShadowed)
    }
  }

  walk(ast, false)

  if (diagnostics.length === 0) {
    return { ok: true, calls }
  }

  // Deduplicate, sort deterministically by (line, column), and cap to 8 diagnostics.
  const seenKeys = new Set()
  const unique = []
  for (const diag of diagnostics) {
    const key = `${diag.line}:${diag.column}:${diag.message}`
    if (seenKeys.has(key)) continue
    seenKeys.add(key)
    unique.push(diag)
  }

  unique.sort((a, b) => (a.line - b.line) || (a.column - b.column) || (a.message < b.message ? -1 : a.message > b.message ? 1 : 0))
  const capped = unique.slice(0, MAX_DIAGNOSTICS)

  return {
    ok: false,
    diagnostics: capped,
    message: formatDiagnostics(capped),
  }
}
