// Tool schemas handed to a model provider. An MCP server may describe a property as a
// union with no `type` of its own, or list null in an enum; a strict provider
// (Moonshot/KIMI validates a subset of JSON Schema) refuses the whole request for that,
// while others accept it. Every connector schema is handed on plain instead, so the same
// tool list works on every provider.

const scalarType = type => typeof type === 'string'
const isSchemaObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

const SCHEMA_UNION_KEYS = ['oneOf', 'anyOf', 'allOf']
const SCHEMA_MAP_KEYS = ['properties', 'patternProperties', 'dependentSchemas']
const SCHEMA_CHILD_KEYS = [
  'items', 'prefixItems', 'additionalItems', 'additionalProperties',
  'unevaluatedProperties', 'unevaluatedItems', 'propertyNames', 'contentSchema',
  'contains', 'not', 'if', 'then', 'else',
]
const REF_DEF_KEYS = ['$ref', '$defs', 'definitions', '$dynamicRef', '$recursiveRef', '$dynamicAnchor', '$recursiveAnchor']
const MAX_REF_DEPTH = 32
const MAX_REF_EXPANSIONS = 5000

// Whether a JSON value satisfies one JSON Schema primitive type name.
function matchesSchemaType(value, type) {
  switch (type) {
    case 'string': return typeof value === 'string'
    case 'boolean': return typeof value === 'boolean'
    case 'integer': return typeof value === 'number' && Number.isInteger(value)
    case 'number': return typeof value === 'number' && Number.isFinite(value)
    case 'array': return Array.isArray(value)
    case 'object': return value !== null && typeof value === 'object' && !Array.isArray(value)
    case 'null': return value === null
    default: return false
  }
}

// A branch a union can fall back to: anything except a bare null. A null-only type
// union ("type": ["null"], or the unsatisfiable empty one) names no usable type either.
const nullBranch = (branch) => {
  const type = branch?.type
  if (type === 'null') return true
  return Array.isArray(type) && !type.some(part => typeof part === 'string' && part !== 'null')
}

// The type a non-empty enum implies, for a schema that carries none.
function enumType(values) {
  const kept = values.filter(value => value !== null)
  if (kept.length === 0) return undefined
  if (kept.every(value => typeof value === 'string')) return 'string'
  if (kept.every(value => typeof value === 'boolean')) return 'boolean'
  if (kept.every(value => typeof value === 'number')) return kept.every(Number.isInteger) ? 'integer' : 'number'
  return undefined
}

// A schema with a type on every node it can name one for, and no null left in a
// scalar enum: the two things a strict provider rejects in an otherwise valid schema.
function typed(node, { negated = false, enumValues } = {}) {
  if (!isSchemaObject(node)) return node
  const out = { ...node }
  for (const key of REF_DEF_KEYS) delete out[key]
  delete out.const
  let narrowedType = false
  for (const key of SCHEMA_UNION_KEYS) {
    const list = node[key]
    const first = list?.find?.(branch => !nullBranch(branch))
      ?? (negated && Array.isArray(list)
        ? list.find(branch => branch?.type === 'null' || (Array.isArray(branch?.type) && branch.type.includes('null')))
        : undefined)
    delete out[key]
    if (first !== undefined) {
      const inheritedEnum = Array.isArray(out.enum) ? out.enum : enumValues
      if (Array.isArray(first.type) && Array.isArray(inheritedEnum)) narrowedType = true
      Object.assign(out, typed(first, { negated, enumValues: Array.isArray(first.enum) ? undefined : inheritedEnum }))
    }
  }
  // A type union collapses to its first non-null type that admits an enum value (or the
  // first non-null type when no enum narrows it); a null-only union disappears in
  // positive schemas so the shape or enum below can name a type, but stays `type: 'null'`
  // inside `not` so null exclusion does not widen into `not: {}` and reject every value.
  const activeEnum = Array.isArray(out.enum) ? out.enum : enumValues
  if (Array.isArray(out.type)) {
    const hasNull = out.type.includes('null')
    const named = out.type.filter(part => typeof part === 'string' && part !== 'null')
    if (named.length > 0) {
      const matched = Array.isArray(activeEnum)
        ? named.find(candidate => activeEnum.some(value => value !== null && matchesSchemaType(value, candidate)))
        : undefined
      out.type = matched ?? named[0]
      if (matched !== undefined) narrowedType = true
    } else if (negated && hasNull) {
      out.type = 'null'
    } else {
      delete out.type
    }
  }
  // Property names and enum/default payloads are data, not schema keywords.
  for (const key of SCHEMA_MAP_KEYS) {
    if (isSchemaObject(out[key])) {
      out[key] = Object.fromEntries(Object.entries(out[key]).map(([name, schema]) => [name, typed(schema, { negated })]))
    }
  }
  // Draft-07 `dependencies` values are either property-name arrays (data) or sub-schemas.
  if (isSchemaObject(out.dependencies)) {
    out.dependencies = Object.fromEntries(Object.entries(out.dependencies).map(([name, value]) => [
      name,
      isSchemaObject(value) ? typed(value, { negated }) : value,
    ]))
  }
  for (const key of SCHEMA_CHILD_KEYS) {
    if (out[key] !== undefined) {
      const childOptions = { negated: key === 'not' ? !negated : negated }
      out[key] = Array.isArray(out[key]) ? out[key].map(item => typed(item, childOptions)) : typed(out[key], childOptions)
    }
  }
  if (out.type === undefined) {
    if (out.properties !== undefined) out.type = 'object'
    else if (out.items !== undefined) out.type = 'array'
    else if (Array.isArray(out.enum)) out.type = enumType(out.enum)
  }
  if (Array.isArray(out.enum) && scalarType(out.type) && out.type !== 'null') {
    const matched = narrowedType ? out.enum.filter(value => value !== null && matchesSchemaType(value, out.type)) : []
    out.enum = matched.length > 0 ? matched : out.enum.filter(value => value !== null)
  }
  return out
}

// Whether any schema-keyword position carries a ref or definition map. Property names
// and literal payloads (default/enum/const) are data and are never inspected.
function hasSchemaRefsOrDefs(node, seen = new WeakSet()) {
  if (!isSchemaObject(node) || seen.has(node)) return false
  seen.add(node)
  for (const key of REF_DEF_KEYS) {
    if (Object.hasOwn(node, key)) return true
  }
  for (const key of SCHEMA_UNION_KEYS) {
    if (Array.isArray(node[key]) && node[key].some(branch => hasSchemaRefsOrDefs(branch, seen))) return true
  }
  for (const key of SCHEMA_MAP_KEYS) {
    if (isSchemaObject(node[key]) && Object.values(node[key]).some(schema => hasSchemaRefsOrDefs(schema, seen))) return true
  }
  if (isSchemaObject(node.dependencies)) {
    for (const value of Object.values(node.dependencies)) {
      if (isSchemaObject(value) && hasSchemaRefsOrDefs(value, seen)) return true
    }
  }
  for (const key of SCHEMA_CHILD_KEYS) {
    const value = node[key]
    if (Array.isArray(value)) {
      if (value.some(item => hasSchemaRefsOrDefs(item, seen))) return true
    } else if (isSchemaObject(value) && hasSchemaRefsOrDefs(value, seen)) {
      return true
    }
  }
  return false
}

// Resolve a local JSON Pointer (`#/...`) against the root schema without touching
// prototype properties.
function resolveLocalPointer(root, ref) {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return undefined
  let current = root
  for (const segment of ref.slice(2).split('/')) {
    let decoded = segment
    try { decoded = decodeURIComponent(segment) } catch {}
    const token = decoded.replace(/~1/g, '/').replace(/~0/g, '~')
    if (current === null || typeof current !== 'object') return undefined
    if (Array.isArray(current)) {
      if (!/^(?:0|[1-9]\d*)$/.test(token) || !Object.hasOwn(current, token)) return undefined
      current = current[Number(token)]
    } else {
      if (!Object.hasOwn(current, token)) return undefined
      current = current[token]
    }
  }
  return isSchemaObject(current) ? current : undefined
}

function inlineChildren(out, root, resolving, ancestors, depth, budget) {
  for (const key of SCHEMA_UNION_KEYS) {
    if (Array.isArray(out[key])) {
      out[key] = out[key].map(branch => inlineRefs(branch, root, resolving, ancestors, depth, budget))
    }
  }
  for (const key of SCHEMA_MAP_KEYS) {
    if (isSchemaObject(out[key])) {
      out[key] = Object.fromEntries(Object.entries(out[key]).map(([name, schema]) => [name, inlineRefs(schema, root, resolving, ancestors, depth, budget)]))
    }
  }
  if (isSchemaObject(out.dependencies)) {
    out.dependencies = Object.fromEntries(Object.entries(out.dependencies).map(([name, value]) => [
      name,
      isSchemaObject(value) ? inlineRefs(value, root, resolving, ancestors, depth, budget) : value,
    ]))
  }
  for (const key of SCHEMA_CHILD_KEYS) {
    const value = out[key]
    if (Array.isArray(value)) {
      out[key] = value.map(item => inlineRefs(item, root, resolving, ancestors, depth, budget))
    } else if (isSchemaObject(value)) {
      out[key] = inlineRefs(value, root, resolving, ancestors, depth, budget)
    }
  }
  return out
}

function inlineRefs(node, root, resolving, ancestors, depth, budget) {
  if (!isSchemaObject(node)) return node
  if (ancestors.has(node)) return {}
  ancestors.add(node)
  try {
    const ref = Object.hasOwn(node, '$ref') && typeof node.$ref === 'string' ? node.$ref : undefined
    const siblings = { ...node }
    for (const key of REF_DEF_KEYS) delete siblings[key]
    inlineChildren(siblings, root, resolving, ancestors, depth, budget)
    if (ref === undefined) return siblings
    // Break recursive cycles (such as Zod's z.json() self-reference through
    // additionalProperties/items) and depth/expansion limits to an unconstrained
    // schema so strict validators like Gemini 4 never reject required $ref loops.
    if (ref === '#' || resolving.has(ref) || depth >= MAX_REF_DEPTH || budget.remaining <= 0) {
      return siblings
    }
    const target = resolveLocalPointer(root, ref)
    if (target === undefined || ancestors.has(target)) return siblings
    budget.remaining -= 1
    resolving.add(ref)
    let expanded
    try {
      expanded = inlineRefs(target, root, resolving, ancestors, depth + 1, budget)
    } finally {
      resolving.delete(ref)
    }
    if (Object.keys(siblings).length === 0) return expanded
    const merged = { ...expanded, ...siblings }
    if (isSchemaObject(expanded.properties) && isSchemaObject(siblings.properties)) {
      merged.properties = { ...expanded.properties, ...siblings.properties }
    }
    if (Array.isArray(expanded.required) && Array.isArray(siblings.required)) {
      merged.required = [...new Set([...expanded.required, ...siblings.required])]
    }
    return merged
  } finally {
    ancestors.delete(node)
  }
}

// Resolve local $ref/$defs in place and break recursive reference cycles while
// preserving unions (oneOf/anyOf) and const discriminators used by built-in tools
// such as `cua`. Schemas with no refs or defs are returned unchanged.
export function inlineToolSchemaRefs(parameters) {
  if (!isSchemaObject(parameters) || !hasSchemaRefsOrDefs(parameters)) return parameters
  return inlineRefs(parameters, parameters, new Set(['#']), new WeakSet(), 0, { remaining: MAX_REF_EXPANSIONS })
}

// One tool's parameters, plain enough for any provider: unions collapsed to their
// first non-null branch, array type unions collapsed to one string, no refs or const,
// every object typed, null out of a scalar enum. The input is never changed.
export function plainToolSchema(parameters) {
  return typed(parameters ?? {})
}
