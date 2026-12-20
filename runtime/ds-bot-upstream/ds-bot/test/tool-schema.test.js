import assert from 'node:assert/strict'
import { test } from 'node:test'
import { z } from 'zod'
import * as cuaProtocol from '@deepseek-ai/dsh-cua/protocol'
const CuaRequest = cuaProtocol.Request
const CuaSystemPointerRequest = cuaProtocol.SystemInputRequest ?? cuaProtocol.SystemPointerRequest
import { inlineToolSchemaRefs, plainToolSchema } from '../src/host/tool-schema.js'

// The schema public#1508 reported from an MCP connector: a union with no type of its
// own, and an enum that lists null. Moonshot/KIMI refused the whole request for it.
const REPORTED = {
  type: 'object',
  properties: {
    sort_order: {
      oneOf: [{ type: 'string' }, { type: 'null' }],
      enum: ['ASC', 'DESC', null],
      description: 'Sort Order: The sort order (ASC or DESC). Defaults to DESC.',
      title: 'Sort Order',
    },
  },
  required: ['sort_order'],
}

test('the reported union property is collapsed to its first non-null branch, without the null enum entry', () => {
  const plain = plainToolSchema(REPORTED)
  assert.deepEqual(plain.properties.sort_order, {
    type: 'string',
    enum: ['ASC', 'DESC'],
    description: 'Sort Order: The sort order (ASC or DESC). Defaults to DESC.',
    title: 'Sort Order',
  })
  assert.equal(plain.type, 'object')
  assert.deepEqual(plain.required, ['sort_order'])
  // The schema given in is never changed: another provider may still be using it.
  assert.ok(Array.isArray(REPORTED.properties.sort_order.oneOf))
  assert.deepEqual(REPORTED.properties.sort_order.enum, ['ASC', 'DESC', null])
})

test('a schema without a type gets the one its shape or enum names', () => {
  const plain = plainToolSchema({
    type: 'object',
    properties: {
      filter: { type: 'object', properties: { status: { enum: ['open', 'closed'] } } },
      ids: { type: 'array', items: { type: 'integer' } },
      mode: { enum: ['fast', 'slow'] },
      flags: { enum: [true, false] },
      count: { enum: [1, 2, 3] },
      bare: {},
    },
  })
  assert.equal(plain.properties.filter.type, 'object')
  assert.equal(plain.properties.filter.properties.status.type, 'string')
  assert.deepEqual(plain.properties.filter.properties.status.enum, ['open', 'closed'])
  assert.equal(plain.properties.ids.items.type, 'integer')
  assert.equal(plain.properties.mode.type, 'string')
  assert.equal(plain.properties.flags.type, 'boolean')
  assert.equal(plain.properties.count.type, 'integer')
  // Nothing names a type for an empty schema, and nothing is invented for it.
  assert.deepEqual(plain.properties.bare, {})
})

test('nested arrays of objects are typed at every level', () => {
  const plain = plainToolSchema({
    type: 'object',
    properties: {
      rows: { type: 'array', items: { properties: { id: { type: 'string' } } } },
    },
  })
  assert.equal(plain.properties.rows.items.type, 'object')
  assert.deepEqual(plain.properties.rows.items.properties.id, { type: 'string' })
})

test('a nullable union keeps the type of its non-null branch and loses the null enum entry', () => {
  const plain = plainToolSchema({ type: 'object', properties: { tag: { anyOf: [{ type: 'null' }, { type: 'integer' }], enum: [1, null] } } })
  assert.deepEqual(plain.properties.tag, { type: 'integer', enum: [1] })
})

test('refs and const are removed, as the local agent bridge already did', () => {
  const plain = plainToolSchema({
    type: 'object',
    $defs: { name: { type: 'string' } },
    properties: {
      name: { $ref: '#/$defs/name' },
      kind: { const: 'row' },
    },
  })
  assert.equal(plain.$defs, undefined)
  assert.deepEqual(plain.properties.name, {})
  assert.deepEqual(plain.properties.kind, {})
})

test('a schema already plain comes out equal, so the tool list is left as it was', () => {
  const plain = { type: 'object', properties: { text: { type: 'string', description: 'x' } }, required: ['text'] }
  assert.deepEqual(plainToolSchema(plain), plain)
  assert.deepEqual(plainToolSchema({}), {})
  assert.deepEqual(plainToolSchema(undefined), {})
})


test('schema keywords used as property names and metadata remain data', () => {
  const input = { type: 'object', properties: {
    items: { type: 'array', items: { type: 'string' } },
    properties: { type: 'string' }, const: { type: 'string' },
    anyOf: { type: 'string' }, $ref: { type: 'string' },
    options: { type: 'object', default: { items: [1], const: 'keep' } },
  } }
  assert.deepEqual(plainToolSchema(input), input)
})

// No array form of a type union survives anywhere in the schema: a strict consumer
// (the Go runtime of antigravity-acp, #2261) unmarshals `type` into a string field
// and crashes on the first tool call otherwise.
const arrayTypes = (node, path = 'root') => {
  const found = []
  if (Array.isArray(node)) {
    node.forEach((item, index) => found.push(...arrayTypes(item, `${path}[${index}]`)))
    return found
  }
  if (node === null || typeof node !== 'object') return found
  if (Array.isArray(node.type)) found.push(`${path}.type`)
  for (const [key, value] of Object.entries(node)) found.push(...arrayTypes(value, `${path}.${key}`))
  return found
}

test('a type union in array form collapses to its first non-null type (#2261)', () => {
  const plain = plainToolSchema({
    type: 'object',
    properties: {
      text: { type: ['string', 'null'] },
      count: { type: ['null', 'integer'] },
      range: { type: ['string', 'number'] },
      mixed: { type: ['string', 'number', 'null'] },
    },
  })
  assert.equal(plain.properties.text.type, 'string')
  assert.equal(plain.properties.count.type, 'integer')
  assert.equal(plain.properties.range.type, 'string')
  assert.equal(plain.properties.mixed.type, 'string')
  assert.deepEqual(arrayTypes(plain), [])
})

test('a null-only or empty type union disappears and the shape or enum names the type instead', () => {
  const plain = plainToolSchema({
    type: 'object',
    properties: {
      shaped: { type: ['null'], properties: { x: { type: 'string' } } },
      listed: { type: ['null'], enum: [1, 2] },
      empty: { type: [] },
      bare: { type: ['null'] },
    },
  })
  assert.equal(plain.properties.shaped.type, 'object')
  assert.equal(plain.properties.listed.type, 'integer')
  assert.deepEqual(plain.properties.empty, {})
  assert.deepEqual(plain.properties.bare, {})
  assert.deepEqual(arrayTypes(plain), [])
})

test('a null-only union branch in oneOf is skipped for a usable one', () => {
  const plain = plainToolSchema({ type: 'object', properties: { v: { oneOf: [{ type: ['null'] }, { type: 'integer' }] } } })
  assert.equal(plain.properties.v.type, 'integer')
})

test('a chosen union branch carrying an array type is collapsed as well', () => {
  const plain = plainToolSchema({ type: 'object', properties: { v: { anyOf: [{ type: ['null', 'number'] }, { type: 'null' }] } } })
  assert.equal(plain.properties.v.type, 'number')
  const direct = plainToolSchema({ type: 'object', properties: { v: { oneOf: [{ type: ['string', 'null'], description: 'x' }] } } })
  assert.equal(direct.properties.v.type, 'string')
})

test('type unions nested in items, prefixItems, additionalProperties and beyond are collapsed everywhere', () => {
  const input = {
    type: 'object',
    properties: {
      rows: { type: 'array', items: { type: ['null', 'integer'] } },
      tuple: { type: 'array', prefixItems: [{ type: ['string', 'null'] }, { type: 'boolean' }], items: { type: ['null', 'number'] } },
      map: { type: 'object', additionalProperties: { type: ['null', 'string'] } },
      old: { type: 'array', additionalItems: { type: ['null', 'boolean'] } },
      held: { type: 'array', contains: { type: ['null', 'integer'] } },
      // eslint-disable-next-line no-thenable
      gated: { if: { type: ['null', 'string'] }, then: { type: ['null', 'integer'] }, else: { type: ['null', 'number'] } },
      denied: { not: { type: ['null', 'string'] } },
      pattern: { type: 'object', patternProperties: { '^x': { type: ['null', 'string'] } } },
      dependent: {
        type: 'object',
        dependentSchemas: {
          x: {
            properties: {
              y: { type: ['null', 'string'] },
              z: { oneOf: [{ type: 'null' }, { type: ['null', 'integer'] }] },
              ref: { $ref: '#/$defs/x', const: 'drop' },
            },
          },
        },
        dependencies: {
          a: ['b'],
          c: { properties: { d: { type: ['null', 'boolean'] } } },
        },
        unevaluatedProperties: { type: ['null', 'string'] },
        propertyNames: { type: ['null', 'string'] },
      },
      arrExtra: { type: 'array', unevaluatedItems: { type: ['null', 'number'] } },
      encoded: { type: 'string', contentSchema: { type: ['null', 'object'], properties: { k: { type: ['null', 'string'] } } } },
    },
  }
  const plain = plainToolSchema(input)
  assert.equal(plain.properties.rows.items.type, 'integer')
  assert.equal(plain.properties.tuple.prefixItems[0].type, 'string')
  assert.equal(plain.properties.tuple.prefixItems[1].type, 'boolean')
  assert.equal(plain.properties.tuple.items.type, 'number')
  assert.equal(plain.properties.map.additionalProperties.type, 'string')
  assert.equal(plain.properties.old.additionalItems.type, 'boolean')
  assert.equal(plain.properties.held.contains.type, 'integer')
  assert.equal(plain.properties.gated.if.type, 'string')
  assert.equal(plain.properties.gated.then.type, 'integer')
  assert.equal(plain.properties.gated.else.type, 'number')
  assert.equal(plain.properties.denied.not.type, 'string')
  assert.equal(plain.properties.pattern.patternProperties['^x'].type, 'string')
  assert.equal(plain.properties.dependent.dependentSchemas.x.type, 'object')
  assert.equal(plain.properties.dependent.dependentSchemas.x.properties.y.type, 'string')
  assert.equal(plain.properties.dependent.dependentSchemas.x.properties.z.type, 'integer')
  assert.deepEqual(plain.properties.dependent.dependentSchemas.x.properties.ref, {})
  assert.deepEqual(plain.properties.dependent.dependencies.a, ['b'])
  assert.equal(plain.properties.dependent.dependencies.c.type, 'object')
  assert.equal(plain.properties.dependent.dependencies.c.properties.d.type, 'boolean')
  assert.equal(plain.properties.dependent.unevaluatedProperties.type, 'string')
  assert.equal(plain.properties.dependent.propertyNames.type, 'string')
  assert.equal(plain.properties.arrExtra.unevaluatedItems.type, 'number')
  assert.equal(plain.properties.encoded.contentSchema.type, 'object')
  assert.equal(plain.properties.encoded.contentSchema.properties.k.type, 'string')
  assert.deepEqual(arrayTypes(plain), [])
})

test('an array type on the root schema is collapsed too', () => {
  const plain = plainToolSchema({ type: ['object', 'null'], properties: { x: { type: 'string' } } })
  assert.equal(plain.type, 'object')
  assert.equal(plain.properties.x.type, 'string')
})

test('a scalar enum next to a type union loses its null entry once the type is a string', () => {
  const plain = plainToolSchema({ type: 'object', properties: { sort: { type: ['string', 'null'], enum: ['ASC', 'DESC', null] } } })
  assert.deepEqual(plain.properties.sort, { type: 'string', enum: ['ASC', 'DESC'] })
})

test('an enum paired with a multi-type union picks the first matching type and retains only matching values', () => {
  const plain = plainToolSchema({
    type: 'object',
    properties: {
      // Only the second declared type admits [1, 2].
      priority: { type: ['string', 'integer'], enum: [1, 2] },
      // First declared type matches 'low'; numeric and null entries drop so every enum value matches type.
      mixed: { type: ['string', 'integer', 'null'], enum: ['low', 1, 2, null] },
      // Integer rejects decimals, so 'number' is selected.
      ratio: { type: ['integer', 'number'], enum: [0.5, 1.5] },
      // Wrapped in oneOf with enum on the parent schema.
      wrapped: { oneOf: [{ type: ['string', 'integer'] }], enum: [10, 20] },
    },
  })
  assert.deepEqual(plain.properties.priority, { type: 'integer', enum: [1, 2] })
  assert.deepEqual(plain.properties.mixed, { type: 'string', enum: ['low'] })
  assert.deepEqual(plain.properties.ratio, { type: 'number', enum: [0.5, 1.5] })
  assert.deepEqual(plain.properties.wrapped, { type: 'integer', enum: [10, 20] })
  assert.deepEqual(arrayTypes(plain), [])
})

test('a null-only type array under `not` stays type: "null" so null exclusion still accepts non-null values', () => {
  const plain = plainToolSchema({
    type: 'object',
    properties: {
      value: { not: { type: ['null'] } },
      wrapped: { not: { anyOf: [{ type: ['null'] }] } },
      nested: { not: { type: 'object', properties: { inner: { type: ['null'] } } } },
      doubleNegated: { not: { not: { type: ['null'] } } },
    },
  })
  assert.deepEqual(plain.properties.value, { not: { type: 'null' } })
  assert.deepEqual(plain.properties.wrapped, { not: { type: 'null' } })
  assert.deepEqual(plain.properties.nested, { not: { type: 'object', properties: { inner: { type: 'null' } } } })
  assert.deepEqual(plain.properties.doubleNegated, { not: { not: {} } })
  assert.deepEqual(arrayTypes(plain), [])
  // Evaluate the normalized `not` predicate directly: non-null (42) passes, null fails.
  const satisfiesNot = (schema, candidate) => {
    const innerType = schema.not?.type
    if (innerType === undefined) return false // empty `not: {}` rejects everything
    return (candidate === null ? 'null' : typeof candidate) !== innerType
  }
  assert.equal(satisfiesNot(plain.properties.value, 42), true)
  assert.equal(satisfiesNot(plain.properties.value, null), false)
})

test('parameters named after schema keywords are kept, with their own type unions collapsed', () => {
  const input = {
    type: 'object',
    properties: {
      type: { type: ['null', 'string'], description: 'a parameter literally called type' },
      const: { type: ['null', 'integer'] },
      oneOf: { type: ['null', 'boolean'] },
      enum: { type: 'string' },
    },
    required: ['type', 'const', 'oneOf', 'enum'],
  }
  const plain = plainToolSchema(input)
  assert.equal(plain.properties.type.type, 'string')
  assert.equal(plain.properties.type.description, 'a parameter literally called type')
  assert.equal(plain.properties.const.type, 'integer')
  assert.equal(plain.properties.oneOf.type, 'boolean')
  assert.equal(plain.properties.enum.type, 'string')
  assert.deepEqual(plain.required, input.required)
  assert.deepEqual(arrayTypes(plain), [])
})

test('the input schema is never mutated and the result is stable under a second pass', () => {
  const input = {
    type: 'object',
    properties: {
      text: { type: ['string', 'null'], enum: ['a', null] },
      rows: { type: 'array', items: { type: ['null', 'integer'] } },
    },
  }
  const snapshot = JSON.parse(JSON.stringify(input))
  const once = plainToolSchema(input)
  assert.deepEqual(input, snapshot)
  const twice = plainToolSchema(once)
  assert.deepEqual(twice, once)
  assert.deepEqual(arrayTypes(once), [])
  assert.deepEqual(arrayTypes(twice), [])
})

// Collect any ref/def keywords in schema-keyword positions (not property names or data).
const REF_DEF_KEYWORDS = ['$ref', '$defs', 'definitions', '$dynamicRef', '$recursiveRef', '$dynamicAnchor', '$recursiveAnchor']
const SCHEMA_MAP_KEYWORDS = ['properties', 'patternProperties', 'dependentSchemas']
const SCHEMA_UNION_KEYWORDS = ['oneOf', 'anyOf', 'allOf']
const SCHEMA_CHILD_KEYWORDS = [
  'items', 'prefixItems', 'additionalItems', 'additionalProperties',
  'unevaluatedProperties', 'unevaluatedItems', 'propertyNames', 'contentSchema',
  'contains', 'not', 'if', 'then', 'else',
]

const findSchemaRefKeywords = (node, path = 'root', seen = new WeakSet()) => {
  const found = []
  if (node === null || typeof node !== 'object' || Array.isArray(node) || seen.has(node)) return found
  seen.add(node)
  for (const key of REF_DEF_KEYWORDS) {
    if (Object.hasOwn(node, key)) found.push(`${path}.${key}`)
  }
  for (const key of SCHEMA_UNION_KEYWORDS) {
    if (Array.isArray(node[key])) {
      node[key].forEach((branch, index) => found.push(...findSchemaRefKeywords(branch, `${path}.${key}[${index}]`, seen)))
    }
  }
  for (const key of SCHEMA_MAP_KEYWORDS) {
    if (node[key] !== null && typeof node[key] === 'object' && !Array.isArray(node[key])) {
      for (const [prop, schema] of Object.entries(node[key])) {
        found.push(...findSchemaRefKeywords(schema, `${path}.${key}.${prop}`, seen))
      }
    }
  }
  if (node.dependencies !== null && typeof node.dependencies === 'object' && !Array.isArray(node.dependencies)) {
    for (const [prop, value] of Object.entries(node.dependencies)) {
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        found.push(...findSchemaRefKeywords(value, `${path}.dependencies.${prop}`, seen))
      }
    }
  }
  for (const key of SCHEMA_CHILD_KEYWORDS) {
    const value = node[key]
    if (Array.isArray(value)) {
      value.forEach((item, index) => found.push(...findSchemaRefKeywords(item, `${path}.${key}[${index}]`, seen)))
    } else if (value !== null && typeof value === 'object') {
      found.push(...findSchemaRefKeywords(value, `${path}.${key}`, seen))
    }
  }
  return found
}

// #2657: @deepseek-ai/dsh-cua builds its schema with z.toJSONSchema(requestSchema),
// which emits a self-referencing $defs.__schema0 for z.json(). Gemini 4 rejects
// the required reference cycle at $defs.__schema0.anyOf.5.additionalProperties.
test('inlineToolSchemaRefs breaks recursive z.json() $ref cycles in the real cua schemas while keeping all operations (#2657)', () => {
  for (const [label, zodSchema] of [['SystemPointerRequest', CuaSystemPointerRequest], ['Request', CuaRequest]]) {
    const raw = { ...z.record(z.string(), z.json()).parse(z.toJSONSchema(zodSchema)), type: 'object' }
    assert.ok(findSchemaRefKeywords(raw).length > 0, `${label} starts with z.json() $defs/$ref`)
    const snapshot = JSON.parse(JSON.stringify(raw))
    const resolved = inlineToolSchemaRefs(raw)
    assert.deepEqual(raw, snapshot, `${label} input is never mutated`)
    assert.deepEqual(findSchemaRefKeywords(resolved), [], `${label} has no remaining $ref/$defs`)
    assert.equal(resolved.type, 'object')
    assert.equal(resolved.oneOf.length, raw.oneOf.length, `${label} keeps every discriminated operation branch`)
    const methods = resolved.oneOf.map(branch => branch.properties?.method?.const)
    assert.ok(methods.includes('getApp') && methods.includes('performAction') && methods.includes('setValue') && methods.includes('screenshot'))
    const performAction = resolved.oneOf.find(branch => branch.properties?.method?.const === 'performAction')
    const setValue = resolved.oneOf.find(branch => branch.properties?.method?.const === 'setValue')
    const expectedJson = {
      anyOf: [
        { type: 'string' },
        { type: 'number' },
        { type: 'boolean' },
        { type: 'null' },
        { type: 'array', items: {} },
        { type: 'object', propertyNames: { type: 'string' }, additionalProperties: {} },
      ],
    }
    assert.deepEqual(performAction.properties.params.properties.argument, expectedJson)
    assert.deepEqual(setValue.properties.params.properties.value, expectedJson)
    // Idempotent fast path: second pass returns the exact same object.
    assert.equal(inlineToolSchemaRefs(resolved), resolved)
  }
})

test('inlineToolSchemaRefs inlines acyclic refs, preserves siblings, handles RFC 6901 escapes, and breaks cycles', () => {
  const input = {
    type: 'object',
    $defs: {
      'a/b~c': { type: 'string', minLength: 1 },
      Alias: { $ref: '#/$defs/a~1b~0c' },
      Pair: {
        type: 'object',
        properties: { x: { type: 'number' } },
        required: ['x'],
      },
      NodeA: {
        type: 'object',
        properties: {
          label: { type: 'string' },
          b: { $ref: '#/$defs/NodeB', description: 'link to B' },
        },
      },
      NodeB: {
        type: 'object',
        properties: {
          a: { $ref: '#/$defs/NodeA', description: 'back to A' },
        },
      },
    },
    properties: {
      escaped: { $ref: '#/$defs/Alias', description: 'escaped pointer' },
      shared1: { $ref: '#/$defs/Pair', properties: { y: { type: 'number' } }, required: ['y'] },
      shared2: { $ref: '#/$defs/Pair' },
      mutual: { $ref: '#/$defs/NodeA' },
      rootSelf: { $ref: '#', description: 'self' },
      missing: { $ref: '#/$defs/DoesNotExist', description: 'fallback' },
      external: { $ref: 'https://example.com/schema.json' },
      proto: { $ref: '#/$defs/__proto__' },
    },
  }
  const out = inlineToolSchemaRefs(input)
  assert.deepEqual(findSchemaRefKeywords(out), [])
  assert.deepEqual(out.properties.escaped, { type: 'string', minLength: 1, description: 'escaped pointer' })
  assert.deepEqual(out.properties.shared1, {
    type: 'object',
    properties: { x: { type: 'number' }, y: { type: 'number' } },
    required: ['x', 'y'],
  })
  assert.deepEqual(out.properties.shared2, { type: 'object', properties: { x: { type: 'number' } }, required: ['x'] })
  assert.deepEqual(out.properties.mutual, {
    type: 'object',
    properties: {
      label: { type: 'string' },
      b: {
        type: 'object',
        description: 'link to B',
        properties: {
          a: { description: 'back to A' },
        },
      },
    },
  })
  assert.deepEqual(out.properties.rootSelf, { description: 'self' })
  assert.deepEqual(out.properties.missing, { description: 'fallback' })
  assert.deepEqual(out.properties.external, {})
  assert.deepEqual(out.properties.proto, {})
})

test('inlineToolSchemaRefs returns schemas without refs/defs unchanged and treats keyword-named properties as data', () => {
  const plain = {
    type: 'object',
    properties: {
      $ref: { type: 'string' },
      $defs: { type: 'object', properties: { inner: { type: 'string' } } },
      definitions: { type: 'string' },
      payload: { type: 'object', default: { $ref: '#/$defs/literal' } },
    },
    required: ['$ref'],
  }
  assert.equal(inlineToolSchemaRefs(plain), plain)
})

test('inlineToolSchemaRefs bounds exponential diamond DAG expansion without throwing', () => {
  const defs = { d0: { type: 'string' } }
  for (let i = 1; i <= 20; i++) {
    defs[`d${i}`] = {
      type: 'object',
      properties: {
        left: { $ref: `#/$defs/d${i - 1}` },
        right: { $ref: `#/$defs/d${i - 1}` },
      },
    }
  }
  const out = inlineToolSchemaRefs({ type: 'object', $defs: defs, properties: { root: { $ref: '#/$defs/d20' } } })
  assert.deepEqual(findSchemaRefKeywords(out), [])
})

test('plainToolSchema strips recursive $defs/$ref/$dynamicRef from Notion-style MCP connector schemas (#2657)', () => {
  const notionQuery = {
    type: 'object',
    $defs: {
      Filter: {
        type: 'object',
        properties: {
          property: { type: 'string' },
          and: { type: 'array', items: { $ref: '#/$defs/Filter' } },
          or: { type: 'array', items: { $ref: '#/$defs/Filter' } },
        },
      },
    },
    properties: {
      data_source_id: { type: 'string' },
      filter: { $ref: '#/$defs/Filter' },
      sorts: { type: 'array', items: { anyOf: [{ $dynamicRef: '#meta' }, { type: 'object', properties: { property: { type: 'string' } } }] } },
    },
    required: ['data_source_id'],
  }
  const plain = plainToolSchema(notionQuery)
  assert.deepEqual(findSchemaRefKeywords(plain), [])
  assert.equal(plain.type, 'object')
  assert.equal(plain.properties.data_source_id.type, 'string')
  assert.deepEqual(plain.properties.filter, {})
  assert.deepEqual(plain.properties.sorts, { type: 'array', items: {} })
})
