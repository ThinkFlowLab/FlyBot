// AST-based closed-allowlist guard for every composer-adjacent mount surface
// across both Desktop (`app/ui/src/composer-area.js`, `app/ui/src/chat.js`) and
// the DSH plugin (`ds-bot/src/client/index.js`).
//
// Parses real ECMAScript AST via `acorn` (already installed in `ds-bot/dev/harness`
// and `app/node_modules`) so regex/division ambiguity, string escapes, template
// literals, aliases, optional calls, `.call`/`.apply`, `React.createElement`, and
// `ctx.slots.register` / `ctx.slots.inject` cannot evade detection.
//
// Enforced closed surfaces (every allowed slot carries an exact/max count):
//   1. `dshInputDock`         — `conversation.input.dock` registrations in `ds-bot/src/client/index.js`
//   2. `dshComposerDock`      — `conversation.composer.dock` registrations in `ds-bot/src/client/index.js`
//   3. `desktopComposerRoot`  — direct children of `.dsb-composer-root` returned by `ComposerArea`
//   4. `desktopCardDock`      — every child inside `CardDock` returned by `ComposerArea`
//   5. `desktopComposerWrap`  — direct children of `.dsb-composer-wrap` returned by `Composer`
//   6. `desktopChatRoot`      — direct children of `.dsb-chat` returned by `Chat`
//   7. `desktopClassicConv`   — direct children of `.dsb-classic-conversation` returned by `Chat`
//
// Plus structural helper/binding invariants:
//   - `ComposerArea`'s `dock(name, element)` must only wrap `element` inside `CardErrorBoundary`
//   - `Chat`'s `transcript` and `composer` bindings must only wrap `Transcript` / `ComposerArea`
//     inside `ChatErrorBoundary` (cannot inject sibling bars via local array/wrapper variables)
//   - `Chat`'s `tail` binding must be wrapped in `useMemo(...)` so streaming renders never
//     recreate the tail element tree
//   - Anchor counts are strictly checked (no dead-code dummy containers, no missing/extra anchors)
//
// CLI:
//   node scripts/composer-slot-guard.mjs          prints current extracted slots
//   node scripts/composer-slot-guard.mjs --write  prunes removed `forbiddenLegacy` entries only
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseModule, unwrapExpr, walkAst } from './lib/acorn.mjs'

const PLUGIN = resolve(import.meta.dirname, '..')
const REPO = resolve(PLUGIN, '..')
export const ALLOWLIST_PATH = join(PLUGIN, 'test', 'composer-slot-allowlist.json')

const FILES = {
  clientIndex: join(PLUGIN, 'src', 'client', 'index.js'),
  composerArea: join(REPO, 'app', 'ui', 'src', 'composer-area.js'),
  chat: join(REPO, 'app', 'ui', 'src', 'chat.js'),
}

export const EXPECTED_SURFACES = Object.freeze([
  'dshInputDock',
  'dshComposerDock',
  'desktopComposerRoot',
  'desktopCardDock',
  'desktopComposerWrap',
  'desktopChatRoot',
  'desktopClassicConv',
])

export const EXPECTED_ANCHORS = Object.freeze({
  dshInputDock: { min: 1 },
  dshComposerDock: { min: 1 },
  desktopComposerRoot: { exact: 1 },
  desktopComposerWrap: { exact: 1 },
  desktopDockHelper: { exact: 1 },
  desktopChatRoot: { exact: 1 },
  desktopClassicConv: { exact: 1 },
  desktopChatBindings: { exact: 1 },
  desktopChatTailMemo: { exact: 1 },
})

const DSH_DOCK_SLOTS = new Set(['conversation.input.dock', 'conversation.composer.dock'])

function evalStaticString(node) {
  const n = unwrapExpr(node)
  if (!n) return null
  if (n.type === 'Literal' && typeof n.value === 'string') return n.value
  if (n.type === 'TemplateLiteral') {
    let out = ''
    for (let i = 0; i < n.quasis.length; i += 1) {
      out += n.quasis[i].value.cooked ?? n.quasis[i].value.raw
      if (i < n.expressions.length) {
        const part = evalStaticString(n.expressions[i])
        if (part === null) return null
        out += part
      }
    }
    return out
  }
  if (n.type === 'BinaryExpression' && n.operator === '+') {
    const left = evalStaticString(n.left)
    const right = evalStaticString(n.right)
    if (left !== null && right !== null) return left + right
  }
  return null
}

function collectClassBranches(node, out = []) {
  const n = unwrapExpr(node)
  if (!n) {
    out.push('<dynamic-class>')
    return out
  }
  const exact = evalStaticString(n)
  if (exact !== null) {
    out.push(exact)
    return out
  }
  if (n.type === 'ConditionalExpression') {
    collectClassBranches(n.consequent, out)
    collectClassBranches(n.alternate, out)
    return out
  }
  if (n.type === 'LogicalExpression') {
    if (n.operator === '&&') {
      out.push('')
      collectClassBranches(n.right, out)
      return out
    }
    if (n.operator === '||' || n.operator === '??') {
      collectClassBranches(n.left, out)
      collectClassBranches(n.right, out)
      return out
    }
  }
  if (n.type === 'TemplateLiteral') {
    const staticParts = n.quasis.map(q => (q.value.cooked ?? q.value.raw)).join(' ')
    out.push(`${staticParts} <dynamic-class>`)
    return out
  }
  out.push('<dynamic-class>')
  return out
}

function getPropertyKey(prop) {
  if (!prop || prop.type !== 'Property') return null
  if (!prop.computed && prop.key.type === 'Identifier') return prop.key.name
  return evalStaticString(prop.key)
}

function getObjectProp(objNode, key) {
  const n = unwrapExpr(objNode)
  if (!n || n.type !== 'ObjectExpression') return null
  let found = null
  for (const prop of n.properties) {
    if (prop.type === 'Property' && getPropertyKey(prop) === key) {
      found = prop.value
    }
  }
  return found
}

// Extract normalized class lists from props.className.
// Dynamic template expressions or non-static expressions inject `<dynamic-class>`
// so ``className={`dsb-composer ${extra}`}`` fails closed instead of normalizing to `dsb-composer`.
function extractClassBranches(propsNode) {
  const val = getObjectProp(propsNode, 'className')
  if (!val) return []
  const raw = collectClassBranches(val)
  const unique = new Set()
  const branches = []
  for (const entry of raw) {
    const tokens = [...new Set(entry.split(/\s+/).filter(Boolean))].sort()
    const normalized = tokens.length > 0 ? tokens : ['<empty-class>']
    const key = normalized.join('.')
    if (!unique.has(key)) {
      unique.add(key)
      branches.push(normalized)
    }
  }
  return branches
}

function hasExactStaticClass(propsNode, className) {
  const branches = extractClassBranches(propsNode)
  return branches.length > 0 && branches.every(tokens => tokens.includes(className) && !tokens.includes('<dynamic-class>'))
}

function normalizedTagClass(propsNode) {
  const branches = extractClassBranches(propsNode)
  if (branches.length === 0) return '(unnamed)'
  // If multiple branches exist (ternary className), join normalized branch lists deterministically.
  return branches.map(tokens => tokens.join('.')).sort().join('|')
}

function isCreateElementCallee(calleeNode) {
  const c = unwrapExpr(calleeNode)
  if (!c) return false
  if (c.type === 'Identifier' && (c.name === 'h' || c.name === 'createElement')) return true
  if (c.type === 'MemberExpression' && !c.computed && c.property.type === 'Identifier' && c.property.name === 'createElement') {
    return true
  }
  return false
}

function isFragmentType(node) {
  const n = unwrapExpr(node)
  if (!n) return false
  if (n.type === 'Identifier' && n.name === 'Fragment') return true
  if (n.type === 'MemberExpression' && !n.computed && n.property.type === 'Identifier' && n.property.name === 'Fragment') {
    return true
  }
  return false
}

// Flatten conditional expressions (`? :`, `&&`, `||`, `??`), arrays, and `Fragment`
// into every concrete leaf AST node rendered in a slot.
export function unwrapBranches(node) {
  const n = unwrapExpr(node)
  if (!n) return []
  if (n.type === 'Literal' && (n.value === null || n.value === false || n.value === true || n.value === '')) return []
  if (n.type === 'Identifier' && n.name === 'undefined') return []

  if (n.type === 'ConditionalExpression') {
    return [...unwrapBranches(n.consequent), ...unwrapBranches(n.alternate)]
  }
  if (n.type === 'LogicalExpression') {
    if (n.operator === '&&') return unwrapBranches(n.right)
    if (n.operator === '||' || n.operator === '??') {
      return [...unwrapBranches(n.left), ...unwrapBranches(n.right)]
    }
  }
  if (n.type === 'ArrayExpression') {
    return n.elements.flatMap((el) => {
      if (!el) return []
      if (el.type === 'SpreadElement') return [el]
      return unwrapBranches(el)
    })
  }
  if (n.type === 'CallExpression' && isCreateElementCallee(n.callee) && isFragmentType(n.arguments[0])) {
    return n.arguments.slice(2).flatMap(arg => (arg.type === 'SpreadElement' ? [arg] : unwrapBranches(arg)))
  }
  return [n]
}


// Binding-origin resolution for slot components: import aliases (including
// `import * as`), local aliases, one-level `.bind(...)` wraps, conditional/
// logical branches and `let` reassignments all resolve to the FULL union of
// original (imported) component names. Every possible target is emitted as a
// slot entry so an unapproved component can never hide beside an allowlisted
// one (true fail-closed over-approximation).
function collectBindingOrigins(ast) {
  const importByLocal = new Map()
  const origins = new Map() // local name -> Set<originalName>
  const passthrough = new Set() // names bound from props.children
  const addOrigin = (name, original) => {
    if (!name || !original) return
    if (!origins.has(name)) origins.set(name, new Set())
    origins.get(name).add(original)
  }
  const collectFrom = (targetName, node, depth = 0) => {
    const n = unwrapExpr(node)
    if (!n || depth > 4 || !targetName) return
    if (n.type === 'Literal' && (n.value === null || n.value === false || n.value === undefined)) return
    if (n.type === 'Identifier') {
      if (n.name === 'undefined') return
      const imp = importByLocal.get(n.name)
      if (imp && imp !== '*') addOrigin(targetName, imp)
      const nested = origins.get(n.name)
      if (nested && nested.size > 0) {
        for (const o of nested) addOrigin(targetName, o)
      } else if (!imp || imp === '*') {
        addOrigin(targetName, n.name)
      }
    } else if (n.type === 'CallExpression') {
      const callee = unwrapExpr(n.callee)
      if (callee?.type === 'MemberExpression' && getMemberPropertyName(callee) === 'bind') {
        collectFrom(targetName, callee.object, depth + 1)
      } else if (depth > 0) {
        // An unknown dynamic branch inside a conditional/logical expression
        // must never silently collapse to only the allowlisted sibling branch.
        addOrigin(targetName, `<dynamic:${targetName}>`)
      }
    } else if (n.type === 'MemberExpression') {
      const prop = getMemberPropertyName(n)
      if (prop) addOrigin(targetName, prop)
      else if (depth > 0) addOrigin(targetName, `<dynamic:${targetName}>`)
    } else if (n.type === 'ConditionalExpression') {
      collectFrom(targetName, n.consequent, depth + 1)
      collectFrom(targetName, n.alternate, depth + 1)
    } else if (n.type === 'LogicalExpression') {
      if (n.operator === '&&') collectFrom(targetName, n.right, depth + 1)
      else {
        collectFrom(targetName, n.left, depth + 1)
        collectFrom(targetName, n.right, depth + 1)
      }
    } else if (depth > 0) {
      addOrigin(targetName, `<dynamic:${targetName}>`)
    }
  }
  for (let pass = 0; pass < 3; pass += 1) {
    walkAst(ast, (node) => {
      if (node.type === 'ImportDeclaration') {
        for (const spec of node.specifiers) {
          if (spec.type === 'ImportNamespaceSpecifier') importByLocal.set(spec.local.name, '*')
          else if (spec.type === 'ImportDefaultSpecifier') importByLocal.set(spec.local.name, 'default')
          else importByLocal.set(spec.local.name, spec.imported.name)
        }
        return undefined
      }
      if ((node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') && node.params?.[0]?.type === 'ObjectPattern') {
        for (const prop of node.params[0].properties) {
          if (prop.type !== 'Property') continue
          const key = prop.key?.name ?? evalStaticString(prop.key)
          if (key === 'children' && prop.value?.type === 'Identifier') passthrough.add(prop.value.name)
        }
        return undefined
      }
      if (node.type === 'VariableDeclarator') {
        if (node.id?.type === 'ObjectPattern' && node.init) {
          for (const prop of node.id.properties) {
            const key = prop.key?.name ?? evalStaticString(prop.key)
            if (key === 'children' && prop.value?.type === 'Identifier') passthrough.add(prop.value.name)
          }
        } else if (node.id?.type === 'Identifier' && node.init) {
          collectFrom(node.id.name, node.init)
        }
        return undefined
      }
      if (node.type === 'AssignmentExpression' && node.left.type === 'Identifier') {
        collectFrom(node.left.name, node.right)
        return undefined
      }
      return undefined
    })
  }
  return { importByLocal, origins, passthrough }
}

function resolveComponentNames(name, bindings) {
  if (!bindings || !name) return [name]
  const imp = bindings.importByLocal.get(name)
  if (imp && imp !== '*') return [imp]
  const set = bindings.origins.get(name)
  if (set && set.size > 0) {
    const out = new Set()
    for (const o of set) {
      const mapped = bindings.importByLocal.get(o)
      out.add(mapped && mapped !== '*' ? mapped : o)
    }
    return [...out]
  }
  return [name]
}

function isPropsChildren(node) {
  const n = unwrapExpr(node)
  if (!n || n.type !== 'MemberExpression') return false
  if (getMemberPropertyName(n) !== 'children') return false
  const obj = unwrapExpr(n.object)
  if (obj?.type === 'Identifier' && obj.name === 'props') return true
  // this.props.children
  return obj?.type === 'MemberExpression' && getMemberPropertyName(obj) === 'props' && obj.object?.type === 'ThisExpression'
}

function describeLeafNodes(node, source, bindings = null) {
  const n = unwrapExpr(node)
  if (!n) return ['expr:<empty>']
  if (n.type === 'SpreadElement') return [`spread:${source.slice(n.start, n.end).replace(/\s+/g, ' ').slice(0, 40)}`]
  if (isPropsChildren(n)) return ['props-children']
  if (n.type === 'Identifier') {
    if (bindings?.passthrough?.has(n.name)) return ['props-children']
    return [`ident:${n.name}`]
  }

  if (n.type === 'CallExpression') {
    const callee = unwrapExpr(n.callee)
    if (callee?.type === 'Identifier' && callee.name === 'dock') {
      const name = evalStaticString(n.arguments[0]) ?? '<dynamic>'
      const innerLeaves = n.arguments[1] ? unwrapBranches(n.arguments[1]) : []
      const innerLabels = innerLeaves.flatMap(l => describeLeafNodes(l, source, bindings))
      if (innerLabels.length === 1) return [`dock:${name}:${innerLabels[0]}`]
      return innerLabels.map(label => `dock:${name}:${label}`)
    }
    if (isCreateElementCallee(callee)) {
      const typeArg = unwrapExpr(n.arguments[0])
      const tag = evalStaticString(typeArg)
      if (tag !== null) {
        return [`tag:${tag}.${normalizedTagClass(n.arguments[1])}`]
      }
      if (typeArg?.type === 'Identifier') {
        return resolveComponentNames(typeArg.name, bindings).map(resolved => `component:${resolved}`)
      }
      if (typeArg?.type === 'MemberExpression') {
        const propName = getMemberPropertyName(typeArg)
        if (propName) return [`component:${propName}`]
      }
      return [`component:<dynamic:${source.slice(typeArg?.start ?? n.start, typeArg?.end ?? n.end).slice(0, 32)}>`]
    }
  }

  return [`expr:${source.slice(n.start, n.end).replace(/\s+/g, ' ').slice(0, 48)}`]
}

function addCount(map, key) {
  map[key] = (map[key] ?? 0) + 1
}

function getMemberPropertyName(memberNode) {
  if (!memberNode || memberNode.type !== 'MemberExpression') return null
  if (!memberNode.computed && memberNode.property.type === 'Identifier') return memberNode.property.name
  return evalStaticString(memberNode.property)
}

function isSlotsObject(node, slotsAliases) {
  const n = unwrapExpr(node)
  if (!n) return false
  if (n.type === 'Identifier' && slotsAliases.has(n.name)) return true
  if (n.type === 'MemberExpression' && getMemberPropertyName(n) === 'slots') return true
  return false
}

// Resolve effective callee & arguments for direct calls, optional calls, `.call(...)`, and `.apply(...)`.
function normalizeCall(callNode) {
  const callee = unwrapExpr(callNode.callee)
  if (!callee) return { callee: null, args: callNode.arguments }
  if (callee.type === 'MemberExpression') {
    const propName = getMemberPropertyName(callee)
    if (propName === 'call') {
      return { callee: unwrapExpr(callee.object), args: callNode.arguments.slice(1) }
    }
    if (propName === 'apply') {
      const arrArg = unwrapExpr(callNode.arguments[1])
      const args = arrArg?.type === 'ArrayExpression' ? arrArg.elements.filter(Boolean) : []
      return { callee: unwrapExpr(callee.object), args }
    }
  }
  return { callee, args: callNode.arguments }
}

// Extract ONLY the exact two CallExpression nodes of the canonical
// `const shadow = (name, options, component) => ctx.slots.inject(name, () => ctx.slots.register({ name, ... }, ...))`
// definition. Walking continues into all nested expressions so any extra `ctx.slots.register/inject`
// smuggled inside the callback or arguments is still caught.
function collectCanonicalShadowExemptCalls(declNode, slotsAliases) {
  if (!declNode || declNode.type !== 'VariableDeclarator' || declNode.id?.type !== 'Identifier' || declNode.id.name !== 'shadow') {
    return []
  }
  const fn = unwrapExpr(declNode.init)
  if (!fn || (fn.type !== 'ArrowFunctionExpression' && fn.type !== 'FunctionExpression')) return []
  const firstParam = fn.params[0]?.type === 'Identifier' ? fn.params[0].name : null
  if (!firstParam) return []
  const injectCall = unwrapExpr(fn.body)
  if (!injectCall || injectCall.type !== 'CallExpression' || injectCall.arguments.length !== 2) return []
  const outerCallee = unwrapExpr(injectCall.callee)
  if (outerCallee?.type !== 'MemberExpression' || getMemberPropertyName(outerCallee) !== 'inject') return []
  if (!isSlotsObject(outerCallee.object, slotsAliases)) return []
  const injectArg0 = unwrapExpr(injectCall.arguments[0])
  if (injectArg0?.type !== 'Identifier' || injectArg0.name !== firstParam) return []

  const factory = unwrapExpr(injectCall.arguments[1])
  if (!factory || factory.type !== 'ArrowFunctionExpression' || factory.body?.type === 'BlockStatement') return []
  const registerCall = unwrapExpr(factory.body)
  if (!registerCall || registerCall.type !== 'CallExpression') return []
  const innerCallee = unwrapExpr(registerCall.callee)
  if (innerCallee?.type !== 'MemberExpression' || getMemberPropertyName(innerCallee) !== 'register') return []
  if (!isSlotsObject(innerCallee.object, slotsAliases)) return []
  const regSpec = unwrapExpr(registerCall.arguments[0])
  const regName = regSpec?.type === 'ObjectExpression' ? unwrapExpr(getObjectProp(regSpec, 'name')) : null
  if (regName?.type !== 'Identifier' || regName.name !== firstParam) return []

  return [injectCall, registerCall]
}

export function extractDshDocks(source) {
  const ast = parseModule(source)
  const bindings = collectBindingOrigins(ast)
  const dshInputDock = {}
  const dshComposerDock = {}

  // Track local aliases of `shadow` and `*.slots`, plus the exact 2 canonical `shadow` inner calls.
  const shadowNames = new Set(['shadow'])
  const slotsAliases = new Set(['slots'])
  const exemptSlotCalls = new Set()
  walkAst(ast, (node) => {
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init) {
      const init = unwrapExpr(node.init)
      if (init?.type === 'Identifier' && shadowNames.has(init.name)) {
        shadowNames.add(node.id.name)
      }
      if (isSlotsObject(init, slotsAliases)) {
        slotsAliases.add(node.id.name)
      }
      for (const callNode of collectCanonicalShadowExemptCalls(node, slotsAliases)) {
        exemptSlotCalls.add(callNode)
      }
    }
  })

  walkAst(ast, (node) => {
    if (node.type !== 'CallExpression') return undefined
    if (exemptSlotCalls.has(node)) return undefined
    const { callee, args } = normalizeCall(node)
    if (!callee) return undefined

    // 1. Canonical `shadow(slot, opts, Component)` (and aliases / optional / `.call` / `.apply`).
    if (callee.type === 'Identifier' && shadowNames.has(callee.name)) {
      const slot = evalStaticString(args[0])
      if (slot === null) {
        addCount(dshInputDock, `<dynamic-shadow-slot>:${source.slice(args[0]?.start ?? node.start, args[0]?.end ?? node.end).slice(0, 32)}`)
        return undefined
      }
      if (!DSH_DOCK_SLOTS.has(slot)) return undefined
      const idNode = getObjectProp(args[1], 'id')
      const id = evalStaticString(idNode) ?? '<dynamic>'
      const compNode = unwrapExpr(args[2])
      const comps = compNode?.type === 'Identifier'
        ? resolveComponentNames(compNode.name, bindings)
        : [`<dynamic:${source.slice(compNode?.start ?? node.start, compNode?.end ?? node.end).slice(0, 32)}>`]
      for (const comp of comps) {
        const sig = `${id}:${comp}`
        if (slot === 'conversation.input.dock') addCount(dshInputDock, sig)
        else addCount(dshComposerDock, sig)
      }
      return undefined
    }

    // 2. Direct calls on `*.slots` (including computed `ctx.slots['register']` or `ctx.slots[dyn]`).
    const isMember = callee.type === 'MemberExpression'
    const onSlotsObj = isMember && isSlotsObject(callee.object, slotsAliases)
    const methodName = callee.type === 'Identifier'
      ? callee.name
      : (isMember ? getMemberPropertyName(callee) : null)

    if (onSlotsObj && methodName === null) {
      addCount(dshInputDock, `<dynamic-slots-method>:${source.slice(callee.start, callee.end).slice(0, 32)}`)
      return undefined
    }
    if (methodName !== 'register' && methodName !== 'inject') return undefined

    const firstArg = unwrapExpr(args[0])
    const slotFromString = evalStaticString(firstArg)
    const slotFromObject = firstArg?.type === 'ObjectExpression'
      ? evalStaticString(getObjectProp(firstArg, 'name'))
      : null
    const slot = slotFromString ?? slotFromObject

    if (slot === null) {
      // On `*.slots.register` / `*.slots.inject` (outside canonical `shadow`), any non-static
      // slot name cannot be proven unrelated to composer docks -> fail closed.
      if (onSlotsObj) {
        addCount(dshInputDock, `<dynamic-direct-${methodName}>:${source.slice(firstArg?.start ?? node.start, firstArg?.end ?? node.end).replace(/\s+/g, ' ').slice(0, 40)}`)
      }
      return undefined
    }
    if (!DSH_DOCK_SLOTS.has(slot)) return undefined

    const id = firstArg?.type === 'ObjectExpression'
      ? (evalStaticString(getObjectProp(firstArg, 'id')) ?? '<anon>')
      : (evalStaticString(getObjectProp(args[1], 'id')) ?? '<anon>')
    const sig = `<direct-${methodName}>:${id}`
    if (slot === 'conversation.input.dock') addCount(dshInputDock, sig)
    else addCount(dshComposerDock, sig)
    return undefined
  })

  return {
    dshInputDock,
    dshComposerDock,
    anchors: {
      dshInputDock: Object.keys(dshInputDock).length,
      dshComposerDock: Object.keys(dshComposerDock).length,
    },
  }
}

function findTopLevelComponentFn(ast, name) {
  for (const stmt of ast.body) {
    const decl = stmt.type === 'ExportNamedDeclaration' ? stmt.declaration : stmt
    if (!decl) continue
    if (decl.type === 'FunctionDeclaration' && decl.id?.name === name) return decl
    if (decl.type === 'VariableDeclaration') {
      for (const d of decl.declarations) {
        if (d.id?.type !== 'Identifier' || d.id.name !== name || !d.init) continue
        const init = unwrapExpr(d.init)
        if (init.type === 'FunctionExpression' || init.type === 'ArrowFunctionExpression') return init
        if (init.type === 'CallExpression' && init.arguments[0]) {
          const arg0 = unwrapExpr(init.arguments[0])
          if (arg0.type === 'FunctionExpression' || arg0.type === 'ArrowFunctionExpression') return arg0
        }
      }
    }
  }
  return null
}

// Collect only ReturnStatements directly inside `fnNode` (NOT inside nested functions).
function collectOwnReturns(fnNode) {
  const returns = []
  if (!fnNode?.body) return returns
  if (fnNode.body.type !== 'BlockStatement') return [fnNode.body]
  for (const stmt of fnNode.body.body) {
    walkAst(stmt, (node) => {
      if (node.type === 'ReturnStatement') {
        if (node.argument) returns.push(node.argument)
        return false
      }
      if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
        return false
      }
      return undefined
    })
  }
  return returns
}

function findDirectBinding(fnNode, varName) {
  if (!fnNode?.body || fnNode.body.type !== 'BlockStatement') return null
  const inits = []
  for (const stmt of fnNode.body.body) {
    if (stmt.type !== 'VariableDeclaration') continue
    for (const d of stmt.declarations) {
      if (d.id?.type === 'Identifier' && d.id.name === varName && d.init) {
        inits.push(d.init)
      }
    }
  }
  return inits.length === 1 ? inits[0] : null
}

function verifyDockHelper(composerAreaFn) {
  const init = unwrapExpr(findDirectBinding(composerAreaFn, 'dock'))
  if (!init || (init.type !== 'ArrowFunctionExpression' && init.type !== 'FunctionExpression')) return 0
  const secondParam = init.params[1]?.type === 'Identifier' ? init.params[1].name : null
  if (!secondParam) return 0
  const returns = collectOwnReturns(init)
  if (returns.length !== 1) return 0
  const ret = unwrapExpr(returns[0])
  if (!ret || ret.type !== 'CallExpression' || !isCreateElementCallee(ret.callee)) return 0
  const typeArg = unwrapExpr(ret.arguments[0])
  if (typeArg?.type !== 'Identifier' || typeArg.name !== 'CardErrorBoundary') return 0
  if (ret.arguments.length !== 3) return 0
  const child = unwrapExpr(ret.arguments[2])
  if (child?.type !== 'Identifier' || child.name !== secondParam) return 0
  return 1
}

function verifyBoundaryWrapper(expr, boundaryComp, innerComp) {
  const n = unwrapExpr(expr)
  if (!n || n.type !== 'CallExpression' || !isCreateElementCallee(n.callee)) return false
  const outer = unwrapExpr(n.arguments[0])
  if (outer?.type !== 'Identifier' || outer.name !== boundaryComp) return false
  if (n.arguments.length !== 3) return false
  const inner = unwrapExpr(n.arguments[2])
  if (!inner || inner.type !== 'CallExpression' || !isCreateElementCallee(inner.callee)) return false
  const innerType = unwrapExpr(inner.arguments[0])
  return innerType?.type === 'Identifier' && innerType.name === innerComp
}

// Walk ONLY real React child positions (`h(type, props, ...children)` arguments.slice(2)
// and conditional/logical/array branches) — never props objects or dead-code properties.
function walkRenderedChildrenOnly(node, visitor) {
  for (const leaf of unwrapBranches(node)) {
    const stop = visitor(leaf)
    if (stop === false) continue
    if (leaf.type === 'CallExpression' && isCreateElementCallee(leaf.callee)) {
      for (const childArg of leaf.arguments.slice(2)) {
        if (childArg.type === 'SpreadElement') continue
        walkRenderedChildrenOnly(childArg, visitor)
      }
    }
  }
}

export function extractComposerAreaSlots(source) {
  const ast = parseModule(source)
  const bindings = collectBindingOrigins(ast)
  const desktopComposerRoot = {}
  const desktopCardDock = {}
  const desktopComposerWrap = {}
  let rootAnchors = 0
  let wrapAnchors = 0
  let dockHelperAnchor = 0

  const composerAreaFn = findTopLevelComponentFn(ast, 'ComposerArea')
  if (composerAreaFn) {
    dockHelperAnchor = verifyDockHelper(composerAreaFn)
    for (const retExpr of collectOwnReturns(composerAreaFn)) {
      for (const rootLeaf of unwrapBranches(retExpr)) {
        const isRootAnchor = rootLeaf.type === 'CallExpression'
          && isCreateElementCallee(rootLeaf.callee)
          && evalStaticString(rootLeaf.arguments[0]) === 'div'
          && hasExactStaticClass(rootLeaf.arguments[1], 'dsb-composer-root')
        if (!isRootAnchor) {
          for (const label of describeLeafNodes(rootLeaf, source, bindings)) addCount(desktopComposerRoot, `<non-anchor-return>:${label}`)
          continue
        }
        rootAnchors += 1
        for (const childArg of rootLeaf.arguments.slice(2)) {
          const leaves = childArg.type === 'SpreadElement' ? [childArg] : unwrapBranches(childArg)
          for (const leaf of leaves) {
            if (
              leaf.type === 'CallExpression'
              && isCreateElementCallee(leaf.callee)
              && unwrapExpr(leaf.arguments[0])?.type === 'Identifier'
              && unwrapExpr(leaf.arguments[0]).name === 'CardDock'
            ) {
              addCount(desktopComposerRoot, 'component:CardDock')
              for (const dockChild of leaf.arguments.slice(2)) {
                const dockLeaves = dockChild.type === 'SpreadElement' ? [dockChild] : unwrapBranches(dockChild)
                for (const dockLeaf of dockLeaves) {
                  for (const label of describeLeafNodes(dockLeaf, source, bindings)) addCount(desktopCardDock, label)
                }
              }
            } else {
              for (const label of describeLeafNodes(leaf, source, bindings)) addCount(desktopComposerRoot, label)
            }
          }
        }
      }
    }
  }

  const composerFn = findTopLevelComponentFn(ast, 'Composer')
  if (composerFn) {
    for (const retExpr of collectOwnReturns(composerFn)) {
      for (const wrapLeaf of unwrapBranches(retExpr)) {
        const isWrapAnchor = wrapLeaf.type === 'CallExpression'
          && isCreateElementCallee(wrapLeaf.callee)
          && evalStaticString(wrapLeaf.arguments[0]) === 'div'
          && hasExactStaticClass(wrapLeaf.arguments[1], 'dsb-composer-wrap')
        if (!isWrapAnchor) {
          for (const label of describeLeafNodes(wrapLeaf, source, bindings)) addCount(desktopComposerWrap, `<non-anchor-return>:${label}`)
          continue
        }
        wrapAnchors += 1
        for (const childArg of wrapLeaf.arguments.slice(2)) {
          const leaves = childArg.type === 'SpreadElement' ? [childArg] : unwrapBranches(childArg)
          for (const leaf of leaves) {
            for (const label of describeLeafNodes(leaf, source, bindings)) addCount(desktopComposerWrap, label)
          }
        }
      }
    }
  }

  return {
    desktopComposerRoot,
    desktopCardDock,
    desktopComposerWrap,
    anchors: {
      desktopComposerRoot: rootAnchors,
      desktopComposerWrap: wrapAnchors,
      desktopDockHelper: dockHelperAnchor,
    },
  }
}

function verifyMemoizedCall(expr) {
  const n = unwrapExpr(expr)
  if (!n || n.type !== 'CallExpression') return false
  const callee = unwrapExpr(n.callee)
  if (!callee) return false
  const isUseMemo = (callee.type === 'Identifier' && callee.name === 'useMemo')
    || (callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier' && callee.property.name === 'useMemo')
  return isUseMemo && n.arguments.length >= 2
}

export function extractChatSlots(source) {
  const ast = parseModule(source)
  const bindings = collectBindingOrigins(ast)
  const desktopChatRoot = {}
  const desktopClassicConv = {}
  let chatAnchors = 0
  let classicConvAnchors = 0
  let chatBindingsAnchor = 0
  let chatTailMemoAnchor = 0

  const chatFn = findTopLevelComponentFn(ast, 'Chat')
  if (chatFn) {
    const transcriptInit = findDirectBinding(chatFn, 'transcript')
    const composerInit = findDirectBinding(chatFn, 'composer')
    const tailInit = findDirectBinding(chatFn, 'tail')
    if (
      verifyBoundaryWrapper(transcriptInit, 'ChatErrorBoundary', 'Transcript')
      && verifyBoundaryWrapper(composerInit, 'ChatErrorBoundary', 'ComposerArea')
    ) {
      chatBindingsAnchor = 1
    }
    if (verifyMemoizedCall(tailInit)) {
      chatTailMemoAnchor = 1
    }

    for (const retExpr of collectOwnReturns(chatFn)) {
      for (const rootLeaf of unwrapBranches(retExpr)) {
        const isChatAnchor = rootLeaf.type === 'CallExpression'
          && isCreateElementCallee(rootLeaf.callee)
          && evalStaticString(rootLeaf.arguments[0]) === 'div'
          && hasExactStaticClass(rootLeaf.arguments[1], 'dsb-chat')
        if (!isChatAnchor) {
          for (const label of describeLeafNodes(rootLeaf, source, bindings)) addCount(desktopChatRoot, `<non-anchor-return>:${label}`)
          continue
        }
        chatAnchors += 1
        for (const childArg of rootLeaf.arguments.slice(2)) {
          const leaves = childArg.type === 'SpreadElement' ? [childArg] : unwrapBranches(childArg)
          for (const leaf of leaves) {
            for (const label of describeLeafNodes(leaf, source, bindings)) addCount(desktopChatRoot, label)
            // Traverse ONLY rendered React children (never props/dead code) to inspect `.dsb-classic-conversation`.
            walkRenderedChildrenOnly(leaf, (inner) => {
              if (
                inner.type === 'CallExpression'
                && isCreateElementCallee(inner.callee)
                && evalStaticString(inner.arguments[0]) === 'section'
                && hasExactStaticClass(inner.arguments[1], 'dsb-classic-conversation')
              ) {
                classicConvAnchors += 1
                for (const convChild of inner.arguments.slice(2)) {
                  const convLeaves = convChild.type === 'SpreadElement' ? [convChild] : unwrapBranches(convChild)
                  for (const convLeaf of convLeaves) {
                    for (const label of describeLeafNodes(convLeaf, source, bindings)) addCount(desktopClassicConv, label)
                  }
                }
                return false
              }
              return undefined
            })
          }
        }
      }
    }
  }

  return {
    desktopChatRoot,
    desktopClassicConv,
    anchors: {
      desktopChatRoot: chatAnchors,
      desktopClassicConv: classicConvAnchors,
      desktopChatBindings: chatBindingsAnchor,
      desktopChatTailMemo: chatTailMemoAnchor,
    },
  }
}


// Assert an allowlisted dock component does not smuggle its own dialog,
// card frame or nested dock inside its declaration. `componentNames` are the
// original names as they appear in the allowlist surfaces; pass the source
// text of the file declaring them. Returns violation strings (empty = clean).
export function findComponentInternalViolations(source, componentNames) {
  const ast = parseModule(source)
  const names = new Set(componentNames)
  const bindings = collectBindingOrigins(ast)
  const violations = []
  const frameTokens = new Set(['bt-q', 'bt-q-raised', 'bt-q-dock', 'bt-q-settled', 'dv-q'])
  const inspect = (declNode, ownName) => {
    walkAst(declNode, (node) => {
      if (node.type === 'CallExpression') {
        const callee = unwrapExpr(node.callee)
        if (callee?.type === 'MemberExpression' && getMemberPropertyName(callee) === 'setAttribute') {
          const key = evalStaticString(node.arguments[0])
          const val = evalStaticString(node.arguments[1])
          if (key === 'role' && (val === 'dialog' || val === 'alertdialog')) {
            violations.push(`${ownName}: contains setAttribute role="${val}"`)
          }
          return undefined
        }
        if (!isCreateElementCallee(callee)) return undefined
        const typeArg = unwrapExpr(node.arguments[0])
        const typeNames = typeArg?.type === 'Identifier'
          ? resolveComponentNames(typeArg.name, bindings)
          : (typeArg?.type === 'MemberExpression' ? [getMemberPropertyName(typeArg)].filter(Boolean) : [])
        for (const typeName of typeNames) {
          if (/Dock$/.test(typeName) && typeName !== ownName) {
            violations.push(`${ownName}: nests dock component ${typeName}`)
          }
        }
        const props = node.arguments[1]
        const role = evalStaticString(getObjectProp(props, 'role'))
        if (role === 'dialog' || role === 'alertdialog') violations.push(`${ownName}: contains role="${role}"`)
        for (const branch of collectClassBranches(getObjectProp(props, 'className'))) {
          for (const token of branch.split(/\s+/)) {
            if (frameTokens.has(token)) violations.push(`${ownName}: contains card frame class "${token}"`)
          }
        }
        return undefined
      }
      return undefined
    })
  }
  for (const stmt of ast.body) {
    const decl = stmt.type === 'ExportNamedDeclaration' ? stmt.declaration : stmt
    if (!decl) continue
    if (decl.type === 'FunctionDeclaration' && names.has(decl.id?.name)) inspect(decl, decl.id.name)
    else if (decl.type === 'VariableDeclaration') {
      for (const d of decl.declarations) {
        if (d.id?.type !== 'Identifier' || !names.has(d.id.name) || !d.init) continue
        inspect(d.init, d.id.name)
      }
    }
  }
  return violations
}

function allowlistedDockNames(allowlist) {
  const names = new Set()
  for (const surface of Object.values(allowlist?.allowed ?? {})) {
    for (const slot of Object.keys(surface ?? {})) {
      const m = slot.match(/component:([A-Za-z0-9_]+)/)
      // CardDock is the sanctioned frame carrier itself (ui/card.js); every
      // other allowlisted *Dock must stay free of its own dialog/frame/nesting.
      if (m && /Dock$/.test(m[1]) && m[1] !== 'CardDock') names.add(m[1])
    }
  }
  return [...names]
}

function sourceDeclaresTopLevel(source, name) {
  let ast
  try { ast = parseModule(source) } catch { return false }
  for (const stmt of ast.body) {
    const decl = stmt.type === 'ExportNamedDeclaration' ? stmt.declaration : stmt
    if (!decl) continue
    if (decl.type === 'FunctionDeclaration' && decl.id?.name === name) return true
    if (decl.type === 'VariableDeclaration') {
      for (const d of decl.declarations) {
        if (d.id?.type === 'Identifier' && d.id.name === name && d.init) return true
      }
    }
  }
  return false
}

function findDockDeclarationSource(name, dirs) {
  const declRe = new RegExp(`(?:function|const|let|var)\\s+${name}\\b|\\b${name}\\s*=(?!=)`)
  for (const dir of dirs) {
    const stack = [dir]
    while (stack.length > 0) {
      const current = stack.pop()
      let entries
      try { entries = readdirSync(current, { withFileTypes: true }) } catch { continue }
      for (const entry of entries) {
        const path = join(current, entry.name)
        if (entry.isDirectory()) { stack.push(path); continue }
        if (!entry.name.endsWith('.js') || path.endsWith(join('ui', 'card.js'))) continue
        const source = readFileSync(path, 'utf8')
        if (declRe.test(source) && sourceDeclaresTopLevel(source, name)) return source
      }
    }
  }
  return null
}

export function scanComposerSlots(files = FILES, { allowlist = undefined } = {}) {
  const dsh = extractDshDocks(readFileSync(files.clientIndex, 'utf8'))
  const composer = extractComposerAreaSlots(readFileSync(files.composerArea, 'utf8'))
  const chat = extractChatSlots(readFileSync(files.chat, 'utf8'))
  const scanned = {
    surfaces: {
      dshInputDock: dsh.dshInputDock,
      dshComposerDock: dsh.dshComposerDock,
      desktopComposerRoot: composer.desktopComposerRoot,
      desktopCardDock: composer.desktopCardDock,
      desktopComposerWrap: composer.desktopComposerWrap,
      desktopChatRoot: chat.desktopChatRoot,
      desktopClassicConv: chat.desktopClassicConv,
    },
    anchors: {
      ...dsh.anchors,
      ...composer.anchors,
      ...chat.anchors,
    },
  }
  const effectiveAllowlist = allowlist === undefined && files === FILES ? readAllowlist() : allowlist
  if (effectiveAllowlist) {
    const dirs = [join(REPO, 'app', 'ui', 'src'), join(PLUGIN, 'src', 'client')]
    const internals = []
    for (const name of allowlistedDockNames(effectiveAllowlist)) {
      const source = findDockDeclarationSource(name, dirs)
      if (!source) internals.push(`${name}: declaration not found in scanned UI dirs`)
      else internals.push(...findComponentInternalViolations(source, [name]))
    }
    scanned.internals = internals
  }
  return scanned
}

export function readAllowlist(path = ALLOWLIST_PATH) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function validateScanSchema(scanned) {
  const errors = []
  const surfaces = scanned?.surfaces
  const anchors = scanned?.anchors
  if (!surfaces || typeof surfaces !== 'object') {
    return ['invalid scan result: missing surfaces object']
  }
  if (!anchors || typeof anchors !== 'object') {
    return ['invalid scan result: missing anchors object']
  }

  for (const name of EXPECTED_SURFACES) {
    if (!Object.prototype.hasOwnProperty.call(surfaces, name) || !surfaces[name] || typeof surfaces[name] !== 'object') {
      errors.push(`missing expected surface "${name}" in scan result`)
    }
  }
  for (const name of Object.keys(surfaces)) {
    if (!EXPECTED_SURFACES.includes(name)) {
      errors.push(`unexpected extra surface "${name}" in scan result`)
    }
  }

  for (const [anchorName, rule] of Object.entries(EXPECTED_ANCHORS)) {
    const count = anchors[anchorName]
    if (!Number.isInteger(count)) {
      errors.push(`invalid anchor count for "${anchorName}": ${String(count)}`)
    } else if (rule.exact !== undefined && count !== rule.exact) {
      errors.push(`anchor "${anchorName}" expected exact count ${rule.exact}, got ${count} (missing, tampered, or duplicated container/helper)`)
    } else if (rule.min !== undefined && count < rule.min) {
      errors.push(`anchor "${anchorName}" expected >= ${rule.min}, got ${count}`)
    }
  }
  for (const anchorName of Object.keys(anchors)) {
    if (!Object.prototype.hasOwnProperty.call(EXPECTED_ANCHORS, anchorName)) {
      errors.push(`unexpected extra anchor "${anchorName}" in scan result`)
    }
  }
  return errors
}

export function evaluateComposerSlots(allowlist, scanned) {
  const violations = validateScanSchema(scanned)
  if (!allowlist || typeof allowlist !== 'object' || !allowlist.allowed || typeof allowlist.allowed !== 'object') {
    violations.push('invalid composer-slot-allowlist.json: missing "allowed" object')
    return violations
  }

  const allowed = allowlist.allowed
  const legacy = allowlist.forbiddenLegacy ?? {}

  for (const surface of EXPECTED_SURFACES) {
    const foundMap = scanned?.surfaces?.[surface]
    if (!foundMap || typeof foundMap !== 'object') continue
    const allowedMap = allowed[surface]
    if (!allowedMap || typeof allowedMap !== 'object' || Array.isArray(allowedMap)) {
      violations.push(`invalid allowlist entry for surface "${surface}": expected { slot: maxCount } object`)
      continue
    }
    const legacyMap = legacy[surface] ?? {}
    for (const [slot, count] of Object.entries(foundMap)) {
      if (!Number.isInteger(count) || count < 0) {
        violations.push(`${surface}: invalid scanned count for "${slot}": ${String(count)}`)
        continue
      }
      if (Object.prototype.hasOwnProperty.call(allowedMap, slot)) {
        const maxAllowed = allowedMap[slot]
        if (!Number.isInteger(maxAllowed) || maxAllowed < 0) {
          violations.push(`${surface}: invalid allowlist maxCount for "${slot}": ${String(maxAllowed)}`)
        } else if (count > maxAllowed) {
          violations.push(`${surface}: allowed slot "${slot}" exceeded maxCount (${count} > ${maxAllowed})`)
        }
        continue
      }
      if (Object.prototype.hasOwnProperty.call(legacyMap, slot)) {
        const maxLegacy = legacyMap[slot]
        if (!Number.isInteger(maxLegacy) || maxLegacy < 0 || count > maxLegacy) {
          violations.push(`${surface}: forbiddenLegacy slot "${slot}" exceeded baseline (${count} > ${String(maxLegacy)})`)
        }
        continue
      }
      violations.push(`${surface}: unapproved slot "${slot}" (${count} found) — persistent status belongs in DynamicIsland, request cards in DeepView (transcript tail); do NOT expand composer-slot-allowlist.json without explicit maintainer approval`)
    }
  }

  for (const violation of scanned?.internals ?? []) violations.push(violation)

  return violations
}

// `--write` ONLY lowers/prunes removed `forbiddenLegacy` entries after validating schema.
// It NEVER adds new allowed slots or raises any maxCount.
export function pruneLegacy(allowlist, scanned) {
  const schemaErrors = validateScanSchema(scanned)
  if (schemaErrors.length > 0) {
    throw new Error(`Refusing to prune legacy with invalid scan schema:\n${schemaErrors.join('\n')}`)
  }
  const nextLegacy = {}
  for (const [surface, legacyMap] of Object.entries(allowlist.forbiddenLegacy ?? {})) {
    const foundMap = scanned.surfaces[surface] ?? {}
    const kept = {}
    for (const [slot, maxCount] of Object.entries(legacyMap).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      const next = Math.min(maxCount, foundMap[slot] ?? 0)
      if (next > 0) kept[slot] = next
    }
    if (Object.keys(kept).length > 0) nextLegacy[surface] = kept
  }
  return {
    ...allowlist,
    forbiddenLegacy: nextLegacy,
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const scanned = scanComposerSlots(undefined, { allowlist: readAllowlist() })
  if (process.argv.includes('--write')) {
    const pruned = pruneLegacy(readAllowlist(), scanned)
    writeFileSync(ALLOWLIST_PATH, `${JSON.stringify(pruned, null, 2)}\n`)
  } else {
    process.stdout.write(`${JSON.stringify(scanned, null, 2)}\n`)
  }
}
