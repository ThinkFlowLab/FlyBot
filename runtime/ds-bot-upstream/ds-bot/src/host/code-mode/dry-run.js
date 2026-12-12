import { TOP_LEVEL_ONLY_TOOLS, adaptToolInputSchema, safeIdent } from './sdk-gen.js'

export const TAINT_SENTINEL = '\u0000__DS_TAINT__\u0000'

const TAINT_SENTINEL_LOWER = TAINT_SENTINEL.toLowerCase()
const MAX_ERRORS = 8
const CLOSING_LINE = 'The script did not run; no tool was called.'

function isTaintedRuntimeValue(value) {
  if (typeof value === 'string') {
    return value.includes(TAINT_SENTINEL) || value.toLowerCase().includes(TAINT_SENTINEL_LOWER)
  }
  if (typeof value === 'number' && Number.isNaN(value)) {
    return true
  }
  return false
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

function effectiveObjectSchema(schema, root, seen = new Set()) {
  const base = resolveSchemaNode(schema, root, seen)
  if (!base || typeof base !== 'object') return null
  if (!Array.isArray(base.allOf) || base.allOf.length === 0) return base

  const nextSeen = new Set(seen)
  nextSeen.add(base)
  const properties = { ...base.properties }
  const required = new Set(Array.isArray(base.required) ? base.required : [])
  let additionalProperties = base.additionalProperties

  for (const branch of base.allOf) {
    const resolved = effectiveObjectSchema(branch, root, nextSeen)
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

function classifyJsValue(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number'
  return typeof value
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

function kindMatchesTypes(actualKind, allowedTypes) {
  if (allowedTypes.has(actualKind)) return true
  if (actualKind === 'integer' && allowedTypes.has('number')) return true
  return false
}

function formatExpectedTypes(allowedTypes) {
  return [...allowedTypes].sort().join(' | ')
}

function deepEqualJson(a, b) {
  if (Object.is(a, b)) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!deepEqualJson(a[i], b[i])) return false
    }
    return true
  }
  const aKeys = Object.keys(a)
  const bKeys = Object.keys(b)
  if (aKeys.length !== bKeys.length) return false
  for (const k of aKeys) {
    if (!Object.hasOwn(b, k) || !deepEqualJson(a[k], b[k])) return false
  }
  return true
}

function makeError(call, toolLabel, message) {
  const err = { tool: toolLabel, message }
  if (Number.isInteger(call?.line) && call.line > 0) {
    err.line = call.line
    err.column = Number.isInteger(call?.column) && call.column > 0 ? call.column : 1
  }
  return err
}

function validateValueAgainstSchema(
  value,
  fieldSchema,
  rootSchema,
  fieldPath,
  taintedSet,
  dotPath,
  call,
  errors,
  seen = new Set(),
) {
  if (fieldPath && taintedSet.has(fieldPath)) return
  if (isTaintedRuntimeValue(value)) return

  const node = effectiveObjectSchema(fieldSchema, rootSchema, seen)
  if (!node || typeof node !== 'object' || seen.has(node)) return
  const nextSeen = new Set(seen)
  nextSeen.add(node)

  const toolLabel = `tools.${dotPath}`
  const targetDesc = fieldPath ? `${toolLabel} property "${fieldPath}"` : toolLabel

  const unionBranches = Array.isArray(node.anyOf)
    ? node.anyOf
    : (Array.isArray(node.oneOf) ? node.oneOf : null)
  if (unionBranches && unionBranches.length > 0) {
    let firstBranchErr = null
    for (const branch of unionBranches) {
      const branchErrors = []
      validateValueAgainstSchema(
        value,
        branch,
        rootSchema,
        fieldPath,
        taintedSet,
        dotPath,
        call,
        branchErrors,
        nextSeen,
      )
      if (branchErrors.length === 0) return
      if (!firstBranchErr) firstBranchErr = branchErrors[0]
    }
    const allowedTypes = collectAllowedTypes(node, rootSchema)
    const actualKind = classifyJsValue(value)
    if (allowedTypes && allowedTypes.size > 0 && !kindMatchesTypes(actualKind, allowedTypes)) {
      errors.push(
        makeError(call, toolLabel, `${targetDesc} expects ${formatExpectedTypes(allowedTypes)}, got ${actualKind}.`),
      )
    } else if (firstBranchErr) {
      errors.push(firstBranchErr)
    }
    return
  }

  if (Object.hasOwn(node, 'const')) {
    if (!deepEqualJson(value, node.const)) {
      errors.push(
        makeError(call, toolLabel, `${targetDesc} must equal ${JSON.stringify(node.const)}, got ${JSON.stringify(value)}.`),
      )
    }
    return
  }

  if (Array.isArray(node.enum) && node.enum.length > 0) {
    const matched = node.enum.some(allowed => deepEqualJson(value, allowed))
    if (!matched) {
      const choices = node.enum.map(v => JSON.stringify(v)).join(', ')
      errors.push(
        makeError(call, toolLabel, `${targetDesc} must be one of ${choices}, got ${JSON.stringify(value)}.`),
      )
    }
    return
  }

  const allowedTypes = collectAllowedTypes(node, rootSchema)
  const actualKind = classifyJsValue(value)
  if (allowedTypes && allowedTypes.size > 0 && !kindMatchesTypes(actualKind, allowedTypes)) {
    errors.push(
      makeError(call, toolLabel, `${targetDesc} expects ${formatExpectedTypes(allowedTypes)}, got ${actualKind}.`),
    )
    return
  }

  if (Array.isArray(value)) {
    const itemSchema = node.items && typeof node.items === 'object' && !Array.isArray(node.items)
      ? node.items
      : null
    const prefixItems = Array.isArray(node.prefixItems) ? node.prefixItems : null
    for (let i = 0; i < value.length; i++) {
      const itemPath = fieldPath ? `${fieldPath}.${i}` : String(i)
      if (taintedSet.has(itemPath) || isTaintedRuntimeValue(value[i])) continue
      const childSchema = prefixItems && i < prefixItems.length ? prefixItems[i] : itemSchema
      if (childSchema) {
        validateValueAgainstSchema(
          value[i],
          childSchema,
          rootSchema,
          itemPath,
          taintedSet,
          dotPath,
          call,
          errors,
          nextSeen,
        )
      }
    }
    return
  }

  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value)
    const hasTaintedKey = keys.some(isTaintedRuntimeValue)
    const props = node.properties && typeof node.properties === 'object' ? node.properties : {}
    const required = Array.isArray(node.required) ? node.required : []

    if (!hasTaintedKey) {
      for (const reqKey of required) {
        if (!Object.hasOwn(value, reqKey)) {
          const reqPath = fieldPath ? `${fieldPath}.${reqKey}` : reqKey
          if (taintedSet.has(reqPath)) continue
          errors.push(
            makeError(call, toolLabel, `${targetDesc} is missing required property "${reqKey}".`),
          )
        }
      }
    }

    if (node.additionalProperties === false) {
      for (const keyName of keys) {
        if (isTaintedRuntimeValue(keyName)) continue
        if (!Object.hasOwn(props, keyName)) {
          errors.push(
            makeError(call, toolLabel, `${targetDesc} does not accept unknown property "${keyName}".`),
          )
        }
      }
    }

    for (const keyName of keys) {
      if (isTaintedRuntimeValue(keyName)) continue
      const childPath = fieldPath ? `${fieldPath}.${keyName}` : keyName
      if (taintedSet.has(childPath) || isTaintedRuntimeValue(value[keyName])) continue
      if (Object.hasOwn(props, keyName)) {
        validateValueAgainstSchema(
          value[keyName],
          props[keyName],
          rootSchema,
          childPath,
          taintedSet,
          dotPath,
          call,
          errors,
          nextSeen,
        )
      } else if (node.additionalProperties && typeof node.additionalProperties === 'object') {
        validateValueAgainstSchema(
          value[keyName],
          node.additionalProperties,
          rootSchema,
          childPath,
          taintedSet,
          dotPath,
          call,
          errors,
          nextSeen,
        )
      }
    }
  }
}

function validateRecordedCall(call, schemaMap, errors) {
  const dotPath = call.dotPath || (Array.isArray(call.path) ? call.path.join('.') : String(call.toolName ?? ''))
  const toolLabel = `tools.${dotPath}`
  const rawSchema = schemaMap.get(call.toolName)
  if (!rawSchema || typeof rawSchema !== 'object') return

  const baseSchema = effectiveObjectSchema(rawSchema, rawSchema)
  if (!baseSchema) return
  const schema = adaptToolInputSchema(call.toolName, baseSchema)

  const input = call.input && typeof call.input === 'object'
    ? call.input
    : { value: undefined, tainted: false, taintedPaths: [] }

  if (input.tainted === true || call.rawArgType === 'tainted' || isTaintedRuntimeValue(input.value)) {
    return
  }

  // Exempt bare-string sugar apply_patch(string) while still catching non-string/non-object scalars.
  if (call.toolName === 'apply_patch') {
    if (call.rawArgType === 'string') return
    if (call.rawArgType !== 'object' && call.rawArgType !== 'undefined') {
      errors.push(
        makeError(call, toolLabel, `${toolLabel} expects string or object, got ${call.rawArgType}.`),
      )
      return
    }
  }

  const required = Array.isArray(schema.required) ? schema.required : []
  if (call.argCount === 0 || call.rawArgType === 'undefined' || input.value === undefined) {
    for (const reqKey of required) {
      errors.push(
        makeError(call, toolLabel, `${toolLabel} is missing required property "${reqKey}".`),
      )
    }
    return
  }

  const taintedSet = new Set(Array.isArray(input.taintedPaths) ? input.taintedPaths : [])
  validateValueAgainstSchema(input.value, schema, rawSchema, '', taintedSet, dotPath, call, errors)
}

function formatErrors(errors) {
  const lines = ['Script dry-run validation failed:']
  for (const err of errors) {
    const loc = err.line ? `Line ${err.line}:${err.column ?? 1}: ` : ''
    lines.push(`- ${loc}${err.message}`)
  }
  lines.push(CLOSING_LINE)
  return lines.join('\n')
}

export async function dryRunScript({
  workerPool,
  code,
  inputs,
  bindings = [],
  toolSchemas,
  topLevelTools,
  unloadedPacks = [],
  timeoutMs = 500,
  signal,
} = {}) {
  if (!workerPool || typeof workerPool.runDryRun !== 'function') {
    return { ok: true, truncated: true, errors: [], calls: [], message: '' }
  }

  let dryRes
  try {
    dryRes = await workerPool.runDryRun({
      code,
      inputs,
      bindings,
      timeoutMs,
      signal,
    })
  } catch {
    return { ok: true, truncated: true, errors: [], calls: [], message: '' }
  }

  const recordedCalls = Array.isArray(dryRes?.recordedCalls) ? dryRes.recordedCalls : []
  const unboundCalls = Array.isArray(dryRes?.unboundCalls) ? dryRes.unboundCalls : []

  // Graceful degradation: timeouts or runtime errors in dynamic scripts never block execution.
  if (!dryRes || dryRes.truncated || !dryRes.ok) {
    return {
      ok: true,
      truncated: true,
      errors: [],
      calls: recordedCalls,
      message: '',
    }
  }

  const schemaMap = normalizeToolSchemas(toolSchemas)
  const topLevelSet = normalizeTopLevelTools(topLevelTools)
  const rawErrors = []

  for (const entry of unboundCalls) {
    const segments = Array.isArray(entry.path) && entry.path.length > 0
      ? entry.path.map(String)
      : String(entry.dotPath ?? '').split('.').filter(Boolean)
    const dotPath = entry.dotPath || segments.join('.')
    if (!dotPath) continue
    const toolLabel = `tools.${dotPath}`

    if (segments.length === 1 && topLevelSet.has(segments[0])) {
      rawErrors.push(
        makeError(
          entry,
          toolLabel,
          `tools.${segments[0]} is a top-level tool; call ${segments[0]} directly outside run_code.`,
        ),
      )
    } else {
      const packName = matchUnloadedPack(segments, dotPath, unloadedPacks)
      if (packName) {
        rawErrors.push(
          makeError(
            entry,
            toolLabel,
            `tools.${dotPath} belongs to unloaded feature pack "${packName}"; call use_pack({ name: "${packName}" }) first.`,
          ),
        )
      } else {
        rawErrors.push(
          makeError(
            entry,
            toolLabel,
            `Unknown tool binding tools.${dotPath}. Check the declared tools reference.`,
          ),
        )
      }
    }
  }

  for (const call of recordedCalls) {
    validateRecordedCall(call, schemaMap, rawErrors)
  }

  if (rawErrors.length === 0) {
    return {
      ok: true,
      errors: [],
      calls: recordedCalls,
      message: '',
    }
  }

  const seen = new Set()
  const unique = []
  for (const err of rawErrors) {
    const key = `${err.line ?? 0}:${err.column ?? 0}:${err.message}`
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(err)
  }
  const capped = unique.slice(0, MAX_ERRORS)

  return {
    ok: false,
    errors: capped,
    calls: recordedCalls,
    message: formatErrors(capped),
  }
}
