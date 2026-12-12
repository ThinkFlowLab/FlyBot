// One-pass AST facts for the UI architecture guard.
//
// A single acorn parse per file produces every fact the guard checks need:
// imports (with original names, so aliases cannot hide a carrier), local
// string/number bindings, element (`h(...)` / `createElement(...)`) calls
// with resolvable prop values, `setAttribute('role', ...)` writes, string
// literals and numeric `zIndex` specks. Checks in `ui-architecture-guard.mjs`
// only filter these facts, so a file is parsed exactly once per scan.
//
// Static evaluation is deliberately small but sound for the shapes the
// codebase actually writes: literals, no-interpolation templates, `+`
// concatenation, literal ternary/logical branches, one-level local `const`
// string bindings, computed literal keys (`['role']`), spread object
// literals and `Array.join`. Anything unresolvable yields `null` (unknown)
// rather than a guess; unresolvable classNames are reported as a
// `dynamicClassNames` audit count instead of being silently waved through.
import { parseModule, unwrapExpr, walkAst } from './acorn.mjs'

const MAX_SET = 16

const isCreateElementName = name => name === 'h' || name === 'createElement' || name === 'jsx' || name === 'jsxs'
const NUMERIC_STRING_RE = /^-?\d+(?:\.\d+)?$/

function isCanonicalDialogImport(imp, file) {
  if (!imp || imp.imported !== 'Dialog') return false
  const src = String(imp.source ?? '')
  if (/(?:^|\/)ui\/(?:dialog|index)(?:\.js)?$/.test(src)) return true
  if (file.startsWith('ds-bot/src/client/ui/') && /^\.\/(?:dialog|index)(?:\.js)?$/.test(src)) return true
  return false
}

function staticNumber(node, numberBindings, depth = 0) {
  if (!node || depth > 8) return null
  const n = unwrapExpr(node)
  if (!n) return null
  if (n.type === 'Literal') {
    if (typeof n.value === 'number' && Number.isFinite(n.value)) return n.value
    if (typeof n.value === 'string' && NUMERIC_STRING_RE.test(n.value.trim())) return Number(n.value.trim())
    return null
  }
  if (n.type === 'Identifier') return numberBindings.get(n.name) ?? null
  if (n.type === 'UnaryExpression' && (n.operator === '+' || n.operator === '-')) {
    const v = staticNumber(n.argument, numberBindings, depth + 1)
    if (v === null) return null
    return n.operator === '-' ? -v : v
  }
  if (n.type === 'BinaryExpression' && (n.operator === '+' || n.operator === '-' || n.operator === '*')) {
    const a = staticNumber(n.left, numberBindings, depth + 1)
    const b = staticNumber(n.right, numberBindings, depth + 1)
    if (a === null || b === null) return null
    if (n.operator === '+') return a + b
    if (n.operator === '-') return a - b
    return a * b
  }
  return null
}

function memberName(node) {
  const n = unwrapExpr(node)
  if (!n || n.type !== 'MemberExpression') return null
  if (!n.computed && n.property.type === 'Identifier') return n.property.name
  return staticStrings(n.property)?.values().next().value ?? null
}

// --- static string evaluation ---------------------------------------------
// Returns a Set of every string `node` may evaluate to, or null when the
// value cannot be proven static. `resolveIdent(name)` supplies local const
// string bindings.
export function staticStrings(node, resolveIdent = () => null, depth = 0) {
  if (!node || depth > 8) return null
  const n = unwrapExpr(node)
  if (!n) return null
  if (n.type === 'Literal') return typeof n.value === 'string' ? new Set([n.value]) : null
  if (n.type === 'Identifier') {
    if (n.name === 'undefined') return new Set([''])
    return resolveIdent(n.name)
  }
  if (n.type === 'TemplateLiteral') {
    let parts = ['']
    for (let i = 0; i < n.quasis.length; i += 1) {
      const cooked = n.quasis[i].value.cooked ?? n.quasis[i].value.raw
      parts = parts.map(p => p + cooked)
      if (i < n.expressions.length) {
        const inner = staticStrings(n.expressions[i], resolveIdent, depth + 1)
        if (!inner) return null
        const next = []
        for (const p of parts) for (const v of inner) next.push(p + v)
        if (next.length > MAX_SET) return null
        parts = [...new Set(next)]
      }
    }
    return new Set(parts)
  }
  if (n.type === 'BinaryExpression' && n.operator === '+') {
    const left = staticStrings(n.left, resolveIdent, depth + 1)
    const right = staticStrings(n.right, resolveIdent, depth + 1)
    if (!left || !right) return null
    const out = new Set()
    for (const a of left) for (const b of right) out.add(a + b)
    return out.size <= MAX_SET ? out : null
  }
  if (n.type === 'ConditionalExpression') {
    const a = staticStrings(n.consequent, resolveIdent, depth + 1)
    const b = staticStrings(n.alternate, resolveIdent, depth + 1)
    if (!a && !b) return null
    return new Set([...(a ?? []), ...(b ?? [])])
  }
  if (n.type === 'LogicalExpression') {
    if (n.operator === '&&') return staticStrings(n.right, resolveIdent, depth + 1)
    if (n.operator === '||' || n.operator === '??') {
      const a = staticStrings(n.left, resolveIdent, depth + 1)
      const b = staticStrings(n.right, resolveIdent, depth + 1)
      if (!a && !b) return null
      return new Set([...(a ?? []), ...(b ?? [])])
    }
  }
  if (n.type === 'CallExpression') {
    // `[..., ...].join(sep)` and `[...].join(' ')` className builders.
    const callee = unwrapExpr(n.callee)
    if (callee?.type === 'MemberExpression' && memberName(callee) === 'join' && callee.object.type === 'ArrayExpression') {
      const sepSet = n.arguments[0] ? staticStrings(n.arguments[0], resolveIdent, depth + 1) : new Set([','])
      if (!sepSet) return null
      let parts = ['']
      for (const el of callee.object.elements) {
        if (!el) continue
        const inner = staticStrings(el, resolveIdent, depth + 1)
        if (!inner) return null
        const next = []
        for (const p of parts) for (const v of inner) for (const s of sepSet) next.push(p === '' ? v : p + s + v)
        if (next.length > MAX_SET) return null
        parts = [...new Set(next)]
      }
      return new Set(parts)
    }
  }
  return null
}

// Possible className branch strings (one string per branch). Templates with
// interpolations keep their static fragments joined by a space so tokens
// like `bt-q` in `` `bt-q ${x}` `` are still seen; fully dynamic values
// return null.
export function classBranches(node, resolveIdent = () => null, depth = 0) {
  if (!node || depth > 8) return null
  const n = unwrapExpr(node)
  if (!n) return null
  const exact = staticStrings(n, resolveIdent, depth)
  if (exact) return [...exact]
  if (n.type === 'ConditionalExpression') {
    const a = classBranches(n.consequent, resolveIdent, depth + 1)
    const b = classBranches(n.alternate, resolveIdent, depth + 1)
    if (!a && !b) return null
    return [...(a ?? []), ...(b ?? [])]
  }
  if (n.type === 'LogicalExpression') {
    if (n.operator === '&&') {
      const right = classBranches(n.right, resolveIdent, depth + 1)
      return right ? ['', ...right] : null
    }
    if (n.operator === '||' || n.operator === '??') {
      const a = classBranches(n.left, resolveIdent, depth + 1)
      const b = classBranches(n.right, resolveIdent, depth + 1)
      if (!a && !b) return null
      return [...(a ?? []), ...(b ?? [])]
    }
  }
  if (n.type === 'TemplateLiteral') {
    return [n.quasis.map(q => q.value.cooked ?? q.value.raw).join(' ')]
  }
  if (n.type === 'ArrayExpression') {
    let parts = ['']
    for (const el of n.elements) {
      if (!el) continue
      const branches = classBranches(el, resolveIdent, depth + 1)
      if (!branches) return null
      const next = []
      for (const p of parts) for (const v of branches) next.push(p === '' ? v : `${p} ${v}`)
      if (next.length > MAX_SET) return null
      parts = [...new Set(next)]
    }
    return parts
  }
  if (n.type === 'Identifier') return resolveIdent(n.name) ? [...resolveIdent(n.name)] : null
  return null
}

function propKey(prop, resolveIdent) {
  if (!prop || prop.type !== 'Property') return null
  if (!prop.computed && prop.key.type === 'Identifier') return prop.key.name
  const keys = staticStrings(prop.key, resolveIdent)
  return keys && keys.size === 1 ? [...keys][0] : null
}

// All values a props object may carry for `key`, plus whether the key is
// present at all (spread object literals are followed one level).
function propValues(propsNode, key, resolveIdent) {
  const n = unwrapExpr(propsNode)
  const values = new Set()
  let present = false
  let unknown = false
  const visit = (node) => {
    const obj = unwrapExpr(node)
    if (!obj) return
    if (obj.type !== 'ObjectExpression') { unknown = true; return }
    for (const prop of obj.properties) {
      if (prop.type === 'SpreadElement') { visit(prop.argument); continue }
      if (propKey(prop, resolveIdent) !== key) continue
      present = true
      const vals = staticStrings(prop.value, resolveIdent)
      if (vals) for (const v of vals) values.add(v)
      else unknown = true
    }
  }
  visit(n)
  return { values: [...values], present, unknown }
}

// --- JSX fallback ----------------------------------------------------------
// acorn core cannot parse JSX and `acorn-jsx` is not installed, so a source
// that fails to parse but contains JSX tags gets regex-extracted tag facts
// instead of a hard failure. A genuine syntax error (no JSX tags) still
// throws with the file name.
function jsxAttrValues(attrText, key) {
  const re = new RegExp(`\\b${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|\\{\\s*(?:'([^']*)'|"([^"]*)")\\s*\\})`, 'g')
  const out = []
  for (const m of attrText.matchAll(re)) out.push(m[1] ?? m[2] ?? m[3] ?? m[4])
  return out
}

function jsxFallbackFacts(text) {
  const elements = []
  let dynamicClassNames = 0
  for (const m of text.matchAll(/<([A-Za-z][\w.]*)\b([^<>]*?)\/?>/g)) {
    const [, tag, attrs] = m
    if (/className\s*=\s*\{/.test(attrs) && !jsxAttrValues(attrs, 'className').length) dynamicClassNames += 1
    elements.push({
      tag: tag.includes('.') ? null : tag,
      typeNames: [tag],
      roleValues: jsxAttrValues(attrs, 'role'),
      typeValues: jsxAttrValues(attrs, 'type'),
      classValues: jsxAttrValues(attrs, 'className'),
      classDynamic: /className\s*=\s*\{[^'"]/.test(attrs),
      carrierKeys: /\bmaskClassName\s*=/.test(attrs) ? ['maskClassName'] : [],
    })
  }
  for (const _match of text.matchAll(/\b(?:h|createElement)\(\s*['"]select['"]/g)) {
    void _match
    elements.push({ tag: 'select', typeNames: [], roleValues: [], typeValues: [], classValues: [], classDynamic: false, carrierKeys: [] })
  }
  return elements.length > 0 ? { elements, dynamicClassNames } : null
}

// --- main analysis ---------------------------------------------------------

export function analyze(file, text) {
  if (file.endsWith('.css')) {
    return { css: true, elements: [], imports: [], stringLiterals: [], identifierNames: new Set(), zIndexSpecks: [], dynamicClassNames: 0, roleValuesAll: [], standaloneDialogRoles: [], approvalTranslationCalls: [] }
  }
  let ast
  try {
    ast = parseModule(text, file)
  } catch (error) {
    const jsx = jsxFallbackFacts(text)
    if (!jsx) throw error
    return {
      css: false,
      elements: jsx.elements,
      imports: [],
      stringLiterals: [],
      identifierNames: new Set(),
      zIndexSpecks: [],
      dynamicClassNames: jsx.dynamicClassNames,
      roleValuesAll: [],
      standaloneDialogRoles: [],
      approvalTranslationCalls: [],
    }
  }

  const imports = [] // {local, imported, source}
  const importByLocal = new Map()
  const stringBindings = new Map() // name -> Set<string> | null
  const numberBindings = new Map() // name -> number
  const originBindings = new Map() // name -> Set<originalName>
  const dialogBindings = new Map() // name -> Set<identifierName | '<unknown>'>
  const reassignedIdents = new Set()
  const identifierNames = new Set()
  const stringLiterals = []
  const zIndexSpecks = []

  walkAst(ast, (node) => {
    if (node.type === 'ImportDeclaration') {
      for (const spec of node.specifiers) {
        const imported = spec.type === 'ImportNamespaceSpecifier'
          ? '*'
          : (spec.type === 'ImportDefaultSpecifier' ? 'default' : spec.imported.name)
        const record = { local: spec.local.name, imported, source: node.source.value }
        imports.push(record)
        importByLocal.set(record.local, record)
      }
    } else if (node.type === 'Identifier') {
      identifierNames.add(node.name)
    } else if (node.type === 'Literal' && typeof node.value === 'string') {
      stringLiterals.push(node.value)
    } else if (node.type === 'TemplateLiteral') {
      stringLiterals.push(node.quasis.map(q => q.value.cooked ?? q.value.raw).join(' '))
    }
    return undefined
  })

  const resolveIdentStrings = name => stringBindings.get(name) ?? null
  // Two passes so `const a = 'x'; const b = a` and forward `let` reassignments
  // settle before facts are read. Union semantics: any assignment that may
  // flow into a name contributes (fail-closed over-approximation).
  for (let pass = 0; pass < 3; pass += 1) {
    walkAst(ast, (node) => {
      if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init) {
        const name = node.id.name
        const strings = staticStrings(node.init, resolveIdentStrings)
        if (strings) {
          const prev = stringBindings.get(name)
          stringBindings.set(name, prev ? new Set([...prev, ...strings]) : strings)
        }
        const numVal = staticNumber(node.init, numberBindings)
        if (numVal !== null) numberBindings.set(name, numVal)
        const origins = new Set()
        const collectOrigin = (n) => {
          const e = unwrapExpr(n)
          if (!e) return
          if (e.type === 'Identifier') {
            const imp = importByLocal.get(e.name)
            if (imp) origins.add(imp.imported)
            for (const o of originBindings.get(e.name) ?? []) origins.add(o)
            origins.add(e.name)
          } else if (e.type === 'CallExpression' && memberName(e.callee) === 'bind') {
            collectOrigin(unwrapExpr(e.callee).object)
          } else if (e.type === 'ConditionalExpression') {
            collectOrigin(e.consequent); collectOrigin(e.alternate)
          } else if (e.type === 'LogicalExpression') {
            collectOrigin(e.left); collectOrigin(e.right)
          }
        }
        const collectDialogRef = (targetName, n) => {
          const e = unwrapExpr(n)
          if (!dialogBindings.has(targetName)) dialogBindings.set(targetName, new Set())
          const bucket = dialogBindings.get(targetName)
          if (!e) { bucket.add('<unknown>'); return }
          if (e.type === 'Identifier') { bucket.add(e.name); return }
          if (e.type === 'MemberExpression' && memberName(e) === 'Dialog' && unwrapExpr(e.object)?.type === 'Identifier') {
            const objImp = importByLocal.get(unwrapExpr(e.object).name)
            if (objImp?.imported === '*' && /(?:^|\/)ui\/(?:dialog|index)(?:\.js)?$/.test(String(objImp.source ?? ''))) {
              bucket.add('<canonical-ns-dialog>')
              return
            }
          }
          if (e.type === 'CallExpression' && memberName(e.callee) === 'bind') {
            collectDialogRef(targetName, unwrapExpr(e.callee).object)
            return
          }
          if (e.type === 'ConditionalExpression') {
            collectDialogRef(targetName, e.consequent)
            collectDialogRef(targetName, e.alternate)
            return
          }
          if (e.type === 'LogicalExpression') {
            if (e.operator === '&&') collectDialogRef(targetName, e.right)
            else {
              collectDialogRef(targetName, e.left)
              collectDialogRef(targetName, e.right)
            }
            return
          }
          bucket.add('<unknown>')
        }
        collectDialogRef(name, node.init)
        collectOrigin(node.init)
        if (origins.size > 0) {
          const prev = originBindings.get(name)
          originBindings.set(name, prev ? new Set([...prev, ...origins]) : origins)
        }
      } else if (node.type === 'AssignmentExpression' && node.left.type === 'Identifier') {
        const name = node.left.name
        reassignedIdents.add(name)
        const strings = staticStrings(node.right, resolveIdentStrings)
        if (strings) {
          const prev = stringBindings.get(name)
          stringBindings.set(name, prev ? new Set([...prev, ...strings]) : strings)
        }
        const numVal = staticNumber(node.right, numberBindings)
        if (numVal !== null) numberBindings.set(name, numVal)
        const addDialogAssign = (n) => {
          const e = unwrapExpr(n)
          if (!dialogBindings.has(name)) dialogBindings.set(name, new Set())
          const bucket = dialogBindings.get(name)
          if (!e) { bucket.add('<unknown>'); return }
          if (e.type === 'Identifier') { bucket.add(e.name); return }
          if (e.type === 'ConditionalExpression') { addDialogAssign(e.consequent); addDialogAssign(e.alternate); return }
          if (e.type === 'LogicalExpression') {
            if (e.operator === '&&') addDialogAssign(e.right)
            else { addDialogAssign(e.left); addDialogAssign(e.right) }
            return
          }
          bucket.add('<unknown>')
        }
        addDialogAssign(node.right)
        const right = unwrapExpr(node.right)
        if (right?.type === 'Identifier') {
          const imp = importByLocal.get(right.name)
          const origins = new Set(originBindings.get(name) ?? [])
          if (imp) origins.add(imp.imported)
          for (const o of originBindings.get(right.name) ?? []) origins.add(o)
          origins.add(right.name)
          originBindings.set(name, origins)
        }
      }
      return undefined
    })
  }

  const resolveTypeName = (node) => {
    const n = unwrapExpr(node)
    if (!n) return []
    if (n.type === 'Identifier') {
      const imp = importByLocal.get(n.name)
      const names = new Set([n.name])
      if (imp) names.add(imp.imported)
      for (const o of originBindings.get(n.name) ?? []) names.add(o)
      return [...names]
    }
    if (n.type === 'MemberExpression') {
      const prop = memberName(n)
      return prop ? [prop] : []
    }
    return []
  }

  const isCanonicalDialogIdent = (identName, seen = new Set()) => {
    if (!identName || identName === '<unknown>' || seen.has(identName)) return false
    if (identName === '<canonical-ns-dialog>') return true
    seen.add(identName)
    const imp = importByLocal.get(identName)
    if (isCanonicalDialogImport(imp, file) && !reassignedIdents.has(identName)) return true
    const sources = dialogBindings.get(identName)
    if (!sources || sources.size === 0) return false
    for (const src of sources) {
      if (!isCanonicalDialogIdent(src, new Set(seen))) return false
    }
    return true
  }

  const isCanonicalDialogNode = (node) => {
    const n = unwrapExpr(node)
    if (!n) return false
    if (n.type === 'Identifier') return isCanonicalDialogIdent(n.name)
    if (n.type === 'MemberExpression' && memberName(n) === 'Dialog') {
      const obj = unwrapExpr(n.object)
      if (obj?.type === 'Identifier') {
        const imp = importByLocal.get(obj.name)
        if (imp?.imported === '*' && /(?:^|\/)ui\/(?:dialog|index)(?:\.js)?$/.test(String(imp.source ?? ''))) return true
      }
    }
    return false
  }

  const isCreateElementCallee = (callee) => {
    if (!callee) return false
    if (callee.type === 'Identifier') {
      if (isCreateElementName(callee.name)) return true
      const imp = importByLocal.get(callee.name)
      if (imp && isCreateElementName(imp.imported)) return true
      for (const o of originBindings.get(callee.name) ?? []) {
        if (isCreateElementName(o)) return true
      }
    }
    if (callee.type === 'MemberExpression') {
      const prop = memberName(callee)
      if (prop === 'createElement' || prop === 'jsx' || prop === 'jsxs') return true
    }
    return false
  }

  const elements = []
  let dynamicClassNames = 0
  const roleValuesAll = []
  const elementPropsObjects = new Set()
  const standaloneDialogRoles = []
  const approvalTranslationCalls = []
  const APPROVAL_ANSWER_STRINGS = new Set(['Allow once', 'Always allow', 'This time'])

  walkAst(ast, (node) => {
    if (node.type === 'CallExpression') {
      const callee = unwrapExpr(node.callee)
      if (isCreateElementCallee(callee) && node.arguments.length >= 1) {
        const [typeNode, propsNode] = node.arguments
        const tagValues = staticStrings(typeNode, resolveIdentStrings)
        const tag = tagValues && tagValues.size === 1 ? [...tagValues][0] : null
        const unwrappedProps = unwrapExpr(propsNode)
        if (unwrappedProps?.type === 'ObjectExpression') {
          elementPropsObjects.add(unwrappedProps)
          for (const prop of unwrappedProps.properties) {
            if (prop.type === 'SpreadElement') {
              const spreadObj = unwrapExpr(prop.argument)
              if (spreadObj?.type === 'ObjectExpression') elementPropsObjects.add(spreadObj)
            }
          }
        }
        const role = propsNode ? propValues(propsNode, 'role', resolveIdentStrings) : { values: [], present: false, unknown: false }
        const type = propsNode ? propValues(propsNode, 'type', resolveIdentStrings) : { values: [], present: false, unknown: false }
        const carrierKeys = propsNode ? ['maskClassName', 'scrimClassName'].filter(k => propValues(propsNode, k, resolveIdentStrings).present) : []
        const layer = propsNode ? propValues(propsNode, 'layer', resolveIdentStrings) : { values: [], present: false, unknown: false }
        const classNode = (() => {
          const p = unwrappedProps
          if (!p || p.type !== 'ObjectExpression') return null
          for (const prop of p.properties) {
            if (prop.type === 'Property' && propKey(prop, resolveIdentStrings) === 'className') return prop.value
            if (prop.type === 'SpreadElement') {
              const inner = propValues(prop.argument, 'className', resolveIdentStrings)
              if (inner.present) return prop.argument
            }
          }
          return null
        })()
        const branches = classNode && unwrapExpr(classNode).type === 'ObjectExpression'
          ? (propValues(classNode, 'className', resolveIdentStrings).values.length
            ? propValues(classNode, 'className', resolveIdentStrings).values
            : null)
          : (classNode ? classBranches(classNode, resolveIdentStrings) : null)
        if (classNode && !branches) dynamicClassNames += 1
        elements.push({
          tag,
          typeNames: resolveTypeName(typeNode),
          canonicalDialog: isCanonicalDialogNode(typeNode),
          roleValues: role.values,
          typeValues: type.values,
          classValues: branches ?? [],
          classDynamic: branches === null && classNode !== null,
          carrierKeys,
          layerValues: layer.values,
        })
      }
      if (callee?.type === 'MemberExpression' && memberName(callee) === 'setAttribute') {
        const keyVals = staticStrings(node.arguments[0], resolveIdentStrings)
        if (keyVals?.has('role')) {
          const vals = staticStrings(node.arguments[1], resolveIdentStrings)
          if (vals) roleValuesAll.push(...vals)
        }
      }
      if (callee?.type === 'MemberExpression' && memberName(callee) === 'setProperty') {
        const keyVals = staticStrings(node.arguments[0], resolveIdentStrings)
        if (keyVals?.has('z-index')) {
          const num = staticNumber(node.arguments[1], numberBindings)
          if (num !== null && num >= 45) zIndexSpecks.push(`zIndex:${num}`)
        }
      }
      if (callee?.type === 'Identifier' && (callee.name === 't' || originBindings.get(callee.name)?.has('t'))) {
        const arg0 = staticStrings(node.arguments[0], resolveIdentStrings)
        if (arg0) {
          for (const s of arg0) {
            if (APPROVAL_ANSWER_STRINGS.has(s)) approvalTranslationCalls.push(s)
          }
        }
      }
    }
    if (node.type === 'AssignmentExpression' && node.left.type === 'MemberExpression' && memberName(node.left) === 'zIndex') {
      const num = staticNumber(node.right, numberBindings)
      if (num !== null && num >= 45) zIndexSpecks.push(`zIndex:${num}`)
    }
    if (node.type === 'ObjectExpression') {
      const isDirectElementProps = elementPropsObjects.has(node)
      for (const prop of node.properties) {
        if (prop.type !== 'Property') continue
        const key = propKey(prop, resolveIdentStrings)
        if (key === 'zIndex' || key === 'z-index') {
          const num = staticNumber(prop.value, numberBindings)
          if (num !== null && num >= 45) zIndexSpecks.push(`zIndex:${num}`)
        } else if (!isDirectElementProps && key === 'role') {
          const vals = staticStrings(prop.value, resolveIdentStrings)
          if (vals) {
            for (const v of vals) {
              if (v === 'dialog' || v === 'alertdialog') standaloneDialogRoles.push(v)
            }
          }
        }
      }
    }
    return undefined
  })

  return {
    css: false,
    elements,
    imports,
    stringLiterals,
    identifierNames,
    zIndexSpecks,
    dynamicClassNames,
    roleValuesAll,
    standaloneDialogRoles,
    approvalTranslationCalls,
    importByLocal,
    originBindings,
    stringBindings,
  }
}
