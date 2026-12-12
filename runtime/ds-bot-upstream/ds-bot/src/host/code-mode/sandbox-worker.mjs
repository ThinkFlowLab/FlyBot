import { GetOwnPropertyNamesFlags, newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core'
import variant from '@jitl/quickjs-ng-wasmfile-release-sync'
import {
  DEFAULT_HEAP_BYTES,
  DEFAULT_STACK_BYTES,
  IMAGE_DATA_PLACEHOLDER,
  MAX_INFLIGHT_CALLS,
  MAX_INFLIGHT_INPUT_BYTES,
  MAX_TIMER_DELAY_MS,
  MAX_TIMERS,
  PROTOCOL_VERSION,
  createFrameReader,
  encodeFrame,
  liftStringSlots,
  omitImageData,
} from './protocol.js'

const BASE64_PATTERN = /^[A-Za-z0-9+/=\s]+$/
const DATA_IMAGE_URI_PATTERN = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/
const URL_OR_PATH_PATTERN = /^(?:https?:\/\/|file:\/\/|\/|[a-zA-Z]:[\\/])/
const TAINT_SENTINEL = '\u0000__DS_TAINT__\u0000'
const DEFAULT_DRY_RUN_TIMEOUT_MS = 500
const DEFAULT_DRY_RUN_HEAP_BYTES = 32 * 1024 * 1024
const DEFAULT_DRY_RUN_MAX_CALLS = 128
const MEM_USED_RE = /^memory used\s+\d+\s+(\d+)/m
const MEM_CHECK_INTERVAL_MS = 10

function readMemoryUsedBytes(rt) {
  try {
    const dump = rt.dumpMemoryUsage()
    const m = MEM_USED_RE.exec(dump)
    return m ? Number(m[1]) : 0
  } catch {
    return 0
  }
}

function writeFrame(header, buffers = []) {
  const parts = encodeFrame(header, buffers)
  if (parts.length <= 2) {
    process.stdout.write(Buffer.concat(parts))
    return
  }
  for (let i = 0; i < parts.length; i++) {
    process.stdout.write(parts[i])
  }
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function parsePositionFromStack(stack, scriptOrigin) {
  if (typeof stack !== 'string' || !stack) return undefined
  const pattern = new RegExp(`(?:\\(|\\bat\\s+)${escapeRegExp(scriptOrigin)}:(\\d+)(?::(\\d+))?\\)?`)
  const lines = stack.split('\n')
  let fallback
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const m = pattern.exec(line)
    if (!m) continue
    const pos = {
      line: Math.max(1, Number(m[1]) - 1),
      column: m[2] ? Number(m[2]) : 1,
    }
    if (!line.includes('at <eval>')) return pos
    if (!fallback) fallback = pos
  }
  return fallback
}

function validateAndNormalizeImage(value) {
  const errMsg = 'image() requires an image block { type: "image", source: { type: "base64", mediaType, data } } or a data:image/...;base64,... URI'

  if (typeof value === 'string') {
    const m = DATA_IMAGE_URI_PATTERN.exec(value)
    if (!m) return { error: `${errMsg}; URLs, file paths, and bare base64 strings are not accepted` }
    const mediaType = m[1].toLowerCase()
    const compact = m[2].replace(/\s+/g, '')
    if (compact.length === 0 || !BASE64_PATTERN.test(compact)) {
      return { error: `${errMsg}; invalid base64 payload in data URI` }
    }
    return {
      image: {
        type: 'image',
        source: { type: 'base64', mediaType, data: compact },
      },
    }
  }

  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { error: errMsg }
  }

  if (value.type !== 'image') return { error: errMsg }
  const source = value.source
  if (source === null || typeof source !== 'object' || Array.isArray(source)) {
    return { error: `${errMsg}; missing source object` }
  }
  if (source.type !== 'base64') {
    return { error: `${errMsg}; source.type must be "base64"` }
  }
  if (typeof source.mediaType !== 'string' || !/^image\/[a-zA-Z0-9.+-]+$/.test(source.mediaType)) {
    return { error: `${errMsg}; source.mediaType must be a valid image/* MIME type` }
  }
  if (typeof source.data !== 'string' || source.data.length === 0) {
    return { error: `${errMsg}; source.data must be a non-empty base64 string` }
  }
  if (source.data === IMAGE_DATA_PLACEHOLDER || URL_OR_PATH_PATTERN.test(source.data)) {
    return { error: `${errMsg}; source.data must contain raw base64 image bytes` }
  }
  const compact = source.data.replace(/\s+/g, '')
  if (compact.length === 0 || !BASE64_PATTERN.test(compact)) {
    return { error: `${errMsg}; source.data is not valid base64` }
  }

  return {
    image: {
      type: 'image',
      source: {
        type: 'base64',
        mediaType: source.mediaType.toLowerCase(),
        data: compact,
      },
    },
  }
}

function formatConsoleValue(item) {
  if (typeof item === 'string') return item
  if (item === undefined) return 'undefined'
  try {
    return JSON.stringify(item)
  } catch {
    return String(item)
  }
}

const BOOTSTRAP_SOURCE = `(function bootstrapSandbox(bridge, config) {
  'use strict'

  for (const name of ['SharedArrayBuffer', 'process', 'fs', 'fetch', 'Bun', 'Deno', 'WebAssembly']) {
    try { delete globalThis[name] } catch {}
  }

  const executeResults = new WeakSet()

  function throwBridgeError(res) {
    if (res && typeof res === 'object' && res.__dsbErr === true) {
      const Ctor = res.kind === 'TypeError' ? TypeError
        : res.kind === 'RangeError' ? RangeError
        : res.kind === 'ReferenceError' ? ReferenceError
        : Error
      throw new Ctor(res.message)
    }
    return res
  }

  function makeError(kind, message, stack, toolUseId) {
    const Ctor = kind === 'TypeError' ? TypeError
      : kind === 'RangeError' ? RangeError
      : kind === 'ReferenceError' ? ReferenceError
      : Error
    const err = new Ctor(message)
    if (typeof stack === 'string' && stack.length > 0) err.stack = stack
    if (typeof toolUseId === 'string' && toolUseId.length > 0) err.toolUseId = toolUseId
    return err
  }

  const rootNode = { children: Object.create(null), toolName: null, path: null }
  const bindings = Array.isArray(config.bindings) ? config.bindings : []
  for (let i = 0; i < bindings.length; i++) {
    const entry = bindings[i]
    if (!entry || !Array.isArray(entry.path) || entry.path.length === 0) continue
    let cur = rootNode
    for (let j = 0; j < entry.path.length; j++) {
      const seg = String(entry.path[j])
      if (!Object.prototype.hasOwnProperty.call(cur.children, seg)) {
        cur.children[seg] = { children: Object.create(null), toolName: null, path: null }
      }
      cur = cur.children[seg]
    }
    cur.toolName = String(entry.toolName)
    cur.path = entry.path.map(String)
  }

  function makeToolFn(toolName, path) {
    const label = 'tools.' + path.join('.')
    const fn = function toolCall(input) {
      const stack = new Error().stack || ''
      return throwBridgeError(bridge.callTool(toolName, path, label, input, stack))
    }
    return Object.freeze(fn)
  }

  function buildNamespace(node, prefix) {
    const target = Object.create(null)
    const keys = Object.keys(node.children)
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]
      const child = node.children[k]
      const childKeys = Object.keys(child.children)
      if (child.toolName !== null && childKeys.length === 0) {
        target[k] = makeToolFn(child.toolName, child.path)
      } else {
        target[k] = buildNamespace(child, prefix + '.' + k)
      }
    }
    Object.freeze(target)
    return new Proxy(target, {
      get(t, prop, receiver) {
        if (typeof prop === 'symbol') return Reflect.get(t, prop, receiver)
        if (prop === 'then' || prop === 'toJSON') return undefined
        if (Object.prototype.hasOwnProperty.call(t, prop)) return t[prop]
        throw new TypeError('Unknown tool binding: ' + prefix + '.' + prop + '. Inspect Object.keys(tools).')
      },
      set() { throw new TypeError('tools is read-only') },
      defineProperty() { throw new TypeError('tools is read-only') },
      deleteProperty() { throw new TypeError('tools is read-only') },
      setPrototypeOf() { throw new TypeError('tools is read-only') },
    })
  }

  const toolsProxy = buildNamespace(rootNode, 'tools')

  const inputTarget = Object.create(null)
  if (config.inputs && typeof config.inputs === 'object') {
    const inputKeys = Object.keys(config.inputs)
    for (let i = 0; i < inputKeys.length; i++) {
      const k = inputKeys[i]
      inputTarget[k] = config.inputs[k]
    }
  }
  Object.freeze(inputTarget)
  const suppliedKeys = Object.keys(inputTarget)
  const suppliedList = suppliedKeys.length > 0 ? suppliedKeys.join(', ') : '(none)'

  const inputsProxy = new Proxy(inputTarget, {
    get(t, prop, receiver) {
      if (typeof prop === 'symbol') return Reflect.get(t, prop, receiver)
      if (prop === 'then' || prop === 'toJSON') return undefined
      if (Object.prototype.hasOwnProperty.call(t, prop)) return t[prop]
      throw new ReferenceError('inputs.' + prop + ' was not supplied; supplied inputs: ' + suppliedList)
    },
    set() { throw new TypeError('inputs is read-only') },
    defineProperty() { throw new TypeError('inputs is read-only') },
    deleteProperty() { throw new TypeError('inputs is read-only') },
    setPrototypeOf() { throw new TypeError('inputs is read-only') },
  })

  function text(value) {
    if (arguments.length === 0) {
      throwBridgeError(bridge.emitText('', false))
      return
    }
    const isExec = arguments.length === 1 && value !== null && typeof value === 'object' && executeResults.has(value)
    throwBridgeError(bridge.emitText(value, isExec))
  }

  function consoleEmit() {
    if (arguments.length === 0) {
      throwBridgeError(bridge.emitText('', false))
      return
    }
    if (arguments.length === 1) {
      text(arguments[0])
      return
    }
    const items = []
    for (let i = 0; i < arguments.length; i++) items.push(arguments[i])
    throwBridgeError(bridge.emitConsole(items))
  }

  const consoleProxy = Object.freeze({
    log: consoleEmit,
    info: consoleEmit,
    debug: consoleEmit,
    warn: consoleEmit,
    error: consoleEmit,
  })

  function image(value) {
    throwBridgeError(bridge.emitImage(value))
  }

  function notify(message) {
    if (typeof message !== 'string' || message.trim().length === 0) {
      throw new TypeError('notify() requires a non-empty string message')
    }
    throwBridgeError(bridge.emitNotify(message))
  }

  function exit() {
    bridge.emitExit()
    throw new Error('__dsb_exit__')
  }

  const maxDelay = config.maxTimerDelayMs
  function scheduleTimer(isInterval, fn, delay) {
    if (typeof fn !== 'function') throw new TypeError('Timer callback must be a function')
    let ms = 0
    if (delay !== undefined) {
      ms = Number(delay)
      if (!Number.isFinite(ms) || ms < 0 || ms > maxDelay) {
        throw new RangeError('Timer delay must be between 0 and ' + maxDelay + ' ms')
      }
    }
    const args = []
    for (let i = 3; i < arguments.length; i++) args.push(arguments[i])
    const wrapped = args.length > 0 ? function timerCallback() { return fn.apply(undefined, args) } : fn
    return throwBridgeError(bridge.setTimer(wrapped, ms, isInterval))
  }

  function setTimeout(fn, delay) {
    const args = [false, fn, delay]
    for (let i = 2; i < arguments.length; i++) args.push(arguments[i])
    return scheduleTimer.apply(undefined, args)
  }

  function setInterval(fn, delay) {
    const args = [true, fn, delay]
    for (let i = 2; i < arguments.length; i++) args.push(arguments[i])
    return scheduleTimer.apply(undefined, args)
  }

  function clearTimeout(id) {
    bridge.clearTimer(id)
  }

  function clearInterval(id) {
    bridge.clearTimer(id)
  }

  function require() {
    throw new TypeError('require is not available inside a Script; use tools and inputs.')
  }

  const globals = {
    tools: toolsProxy,
    inputs: inputsProxy,
    text,
    console: consoleProxy,
    image,
    notify,
    exit,
    setTimeout,
    setInterval,
    clearTimeout,
    clearInterval,
    require,
  }

  for (const name of Object.keys(globals)) {
    Object.defineProperty(globalThis, name, {
      value: globals[name],
      writable: false,
      enumerable: true,
      configurable: false,
    })
  }

  return {
    registerExecuteResult(obj) {
      if (obj !== null && typeof obj === 'object') executeResults.add(obj)
    },
    makeError,
    isArray: Array.isArray,
    isError(v) { return v instanceof Error },
    isNull(v) { return v === null },
    isSame(a, b) { return Object.is(a, b) },
  }
})`

const DRY_RUN_BOOTSTRAP_SOURCE = `(function bootstrapDryRun(bridge, config) {
  'use strict'

  for (const name of ['SharedArrayBuffer', 'process', 'fs', 'fetch', 'Bun', 'Deno', 'WebAssembly']) {
    try { delete globalThis[name] } catch {}
  }

  const TAINT_SENTINEL = typeof config.taintSentinelJson === 'string'
    ? JSON.parse(config.taintSentinelJson)
    : String(config.taintSentinel || '')
  const TAINT_SENTINEL_LOWER = TAINT_SENTINEL.toLowerCase()
  const taintedProxies = new WeakSet()

  function isTaintedString(str) {
    return typeof str === 'string' && TAINT_SENTINEL.length > 0 && (
      str.includes(TAINT_SENTINEL) ||
      str.toLowerCase().includes(TAINT_SENTINEL_LOWER)
    )
  }

  function isTaintedValue(val) {
    if (val !== null && (typeof val === 'object' || typeof val === 'function') && taintedProxies.has(val)) {
      return true
    }
    if (typeof val === 'number' && Number.isNaN(val)) {
      return true
    }
    if (isTaintedString(val)) {
      return true
    }
    return false
  }

  function makeTainted() {
    const fn = function __tainted() {}
    const proxy = new Proxy(fn, {
      get(_target, prop) {
        if (prop === 'then') return undefined
        if (prop === Symbol.toPrimitive) {
          return function toPrimitive(hint) {
            return hint === 'number' ? NaN : TAINT_SENTINEL
          }
        }
        if (prop === 'toString' || prop === 'valueOf') {
          return function toTaintedString() { return TAINT_SENTINEL }
        }
        if (prop === Symbol.iterator) {
          return function* taintedIterator() {
            yield makeTainted()
          }
        }
        if (prop === 'length') return 1
        if (prop === 'map' || prop === 'flatMap') {
          return function taintedMap(cb) {
            if (typeof cb !== 'function') return [makeTainted()]
            try {
              const out = cb(makeTainted(), 0, [makeTainted()])
              return prop === 'flatMap' && Array.isArray(out) ? out : [out]
            } catch {
              return [makeTainted()]
            }
          }
        }
        if (prop === 'filter') {
          return function taintedFilter(cb) {
            if (typeof cb === 'function') {
              try {
                cb(makeTainted(), 0, [makeTainted()])
              } catch {}
            }
            return [makeTainted()]
          }
        }
        if (prop === 'forEach') {
          return function taintedForEach(cb) {
            if (typeof cb !== 'function') return
            try {
              cb(makeTainted(), 0, [makeTainted()])
            } catch {}
          }
        }
        if (prop === 'find') {
          return function taintedFind(cb) {
            if (typeof cb === 'function') {
              try {
                cb(makeTainted(), 0, [makeTainted()])
              } catch {}
            }
            return makeTainted()
          }
        }
        if (prop === 'reduce') {
          return function taintedReduce(cb, init) {
            if (typeof cb !== 'function') return makeTainted()
            try {
              const acc = arguments.length >= 2 ? init : makeTainted()
              return cb(acc, makeTainted(), 0, [makeTainted()])
            } catch {
              return makeTainted()
            }
          }
        }
        if (prop === 'split') {
          return function taintedSplit() { return [TAINT_SENTINEL] }
        }
        if (
          prop === 'slice' ||
          prop === 'trim' ||
          prop === 'toLowerCase' ||
          prop === 'toUpperCase' ||
          prop === 'replace' ||
          prop === 'replaceAll' ||
          prop === 'join' ||
          prop === 'substring' ||
          prop === 'substr' ||
          prop === 'padStart' ||
          prop === 'padEnd' ||
          prop === 'repeat' ||
          prop === 'concat'
        ) {
          return function taintedStringMethod() { return TAINT_SENTINEL }
        }
        if (prop === 'toJSON') {
          return function taintedToJSON() { return TAINT_SENTINEL }
        }
        if (typeof prop === 'symbol') return undefined
        return makeTainted()
      },
      apply() {
        return makeTainted()
      },
      construct() {
        return makeTainted()
      },
      has() {
        return true
      },
      ownKeys() {
        return ['prototype', TAINT_SENTINEL]
      },
      getOwnPropertyDescriptor(target, prop) {
        if (prop === 'prototype') {
          return Reflect.getOwnPropertyDescriptor(target, 'prototype')
        }
        if (prop === TAINT_SENTINEL) {
          return {
            configurable: true,
            enumerable: true,
            writable: true,
            value: makeTainted(),
          }
        }
        return undefined
      },
    })
    taintedProxies.add(proxy)
    return proxy
  }

  const origJsonParse = JSON.parse
  JSON.parse = function dryJsonParse(inputText, reviver) {
    if (isTaintedValue(inputText)) return makeTainted()
    return origJsonParse.call(JSON, inputText, reviver)
  }

  function getRawArgType(arg, hasArg) {
    if (!hasArg || arg === undefined) return 'undefined'
    if (isTaintedValue(arg)) return 'tainted'
    if (arg === null) return 'null'
    if (Array.isArray(arg)) return 'array'
    return typeof arg
  }

  function serializeWithTaint(rootValue) {
    if (isTaintedValue(rootValue)) {
      return { value: TAINT_SENTINEL, tainted: true, taintedPaths: [] }
    }

    const taintedPaths = []
    const ancestors = new Set()

    function walk(node, pathPrefix, depth) {
      if (depth > 16) {
        if (pathPrefix) taintedPaths.push(pathPrefix)
        return TAINT_SENTINEL
      }
      if (isTaintedValue(node)) {
        if (pathPrefix) taintedPaths.push(pathPrefix)
        return TAINT_SENTINEL
      }
      if (node === null) return null
      const t = typeof node
      if (t === 'boolean' || t === 'string') return node
      if (t === 'number') return Number.isFinite(node) ? node : null
      if (t === 'undefined' || t === 'function' || t === 'symbol' || t === 'bigint') return undefined

      if (ancestors.has(node)) {
        if (pathPrefix) taintedPaths.push(pathPrefix)
        return TAINT_SENTINEL
      }
      ancestors.add(node)
      try {
        if (Array.isArray(node)) {
          const out = []
          for (let i = 0; i < node.length; i++) {
            const childPath = pathPrefix ? (pathPrefix + '.' + i) : String(i)
            const item = walk(node[i], childPath, depth + 1)
            out.push(item === undefined ? null : item)
          }
          return out
        }

        const out = {}
        const keys = Object.keys(node)
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i]
          const childPath = pathPrefix ? (pathPrefix + '.' + k) : k
          let propVal
          try {
            propVal = node[k]
          } catch {
            taintedPaths.push(childPath)
            out[k] = TAINT_SENTINEL
            continue
          }
          const serialized = walk(propVal, childPath, depth + 1)
          if (serialized !== undefined) {
            out[k] = serialized
          }
        }
        return out
      } finally {
        ancestors.delete(node)
      }
    }

    const value = walk(rootValue, '', 0)
    return {
      value,
      tainted: false,
      taintedPaths,
    }
  }

  function recordBoundInvocation(toolName, path, argList) {
    const stack = new Error().stack || ''
    const hasArg = argList.length > 0
    const arg0 = hasArg ? argList[0] : undefined
    const rawArgType = getRawArgType(arg0, hasArg)
    const serialized = hasArg
      ? serializeWithTaint(arg0)
      : { value: undefined, tainted: false, taintedPaths: [] }
    bridge.recordCall(toolName, path, JSON.stringify(serialized), rawArgType, argList.length, stack)
    return makeTainted()
  }

  function makeUnboundProxy(path) {
    const fn = function __unbound() {}
    return new Proxy(fn, {
      get(_target, prop) {
        if (prop === 'then') return undefined
        if (prop === Symbol.toPrimitive) {
          return function toPrimitive() { return TAINT_SENTINEL }
        }
        if (prop === 'toString' || prop === 'valueOf') {
          return function toUnboundString() { return TAINT_SENTINEL }
        }
        if (typeof prop === 'symbol') return undefined
        return makeUnboundProxy(path.concat(String(prop)))
      },
      apply() {
        const stack = new Error().stack || ''
        bridge.recordUnbound(path, stack)
        return makeTainted()
      },
    })
  }

  const rootNode = { children: Object.create(null), toolName: null, path: null }
  const bindings = Array.isArray(config.bindings) ? config.bindings : []
  for (let i = 0; i < bindings.length; i++) {
    const entry = bindings[i]
    if (!entry || !Array.isArray(entry.path) || entry.path.length === 0) continue
    let cur = rootNode
    for (let j = 0; j < entry.path.length; j++) {
      const seg = String(entry.path[j])
      if (!Object.prototype.hasOwnProperty.call(cur.children, seg)) {
        cur.children[seg] = { children: Object.create(null), toolName: null, path: null }
      }
      cur = cur.children[seg]
    }
    cur.toolName = String(entry.toolName)
    cur.path = entry.path.map(String)
  }

  function makeDryToolFn(toolName, path) {
    const fn = function dryToolCall() {
      return recordBoundInvocation(toolName, path, arguments)
    }
    return new Proxy(fn, {
      get(t, prop, receiver) {
        if (typeof prop === 'symbol') return Reflect.get(t, prop, receiver)
        if (prop === 'then' || prop === 'toJSON') return undefined
        if (prop in t) return Reflect.get(t, prop, receiver)
        return makeUnboundProxy(path.concat(String(prop)))
      },
      apply(t, thisArg, argList) {
        return Reflect.apply(t, thisArg, argList)
      },
    })
  }

  function buildDryNamespace(node, path) {
    const target = function __dryNs() {}
    const keys = Object.keys(node.children)
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]
      const child = node.children[k]
      const childKeys = Object.keys(child.children)
      const childPath = path.concat(k)
      if (child.toolName !== null && childKeys.length === 0) {
        target[k] = makeDryToolFn(child.toolName, child.path)
      } else {
        target[k] = buildDryNamespace(child, childPath)
      }
    }
    return new Proxy(target, {
      get(t, prop, receiver) {
        if (typeof prop === 'symbol') return Reflect.get(t, prop, receiver)
        if (prop === 'then' || prop === 'toJSON') return undefined
        if (Object.prototype.hasOwnProperty.call(t, prop)) return t[prop]
        return makeUnboundProxy(path.concat(String(prop)))
      },
      apply(_t, _thisArg, argList) {
        if (node.toolName !== null) {
          return recordBoundInvocation(node.toolName, node.path, argList)
        }
        if (path.length > 0) {
          const stack = new Error().stack || ''
          bridge.recordUnbound(path, stack)
        }
        return makeTainted()
      },
      set() { throw new TypeError('tools is read-only') },
      defineProperty() { throw new TypeError('tools is read-only') },
      deleteProperty() { throw new TypeError('tools is read-only') },
      setPrototypeOf() { throw new TypeError('tools is read-only') },
    })
  }

  const toolsProxy = buildDryNamespace(rootNode, [])

  const inputTarget = Object.create(null)
  if (config.inputs && typeof config.inputs === 'object') {
    const inputKeys = Object.keys(config.inputs)
    for (let i = 0; i < inputKeys.length; i++) {
      const k = inputKeys[i]
      inputTarget[k] = config.inputs[k]
    }
  }
  Object.freeze(inputTarget)
  const suppliedKeys = Object.keys(inputTarget)
  const suppliedList = suppliedKeys.length > 0 ? suppliedKeys.join(', ') : '(none)'

  const inputsProxy = new Proxy(inputTarget, {
    get(t, prop, receiver) {
      if (typeof prop === 'symbol') return Reflect.get(t, prop, receiver)
      if (prop === 'then' || prop === 'toJSON') return undefined
      if (Object.prototype.hasOwnProperty.call(t, prop)) return t[prop]
      throw new ReferenceError('inputs.' + prop + ' was not supplied; supplied inputs: ' + suppliedList)
    },
    set() { throw new TypeError('inputs is read-only') },
    defineProperty() { throw new TypeError('inputs is read-only') },
    deleteProperty() { throw new TypeError('inputs is read-only') },
    setPrototypeOf() { throw new TypeError('inputs is read-only') },
  })

  function noop() {}
  function noopTimer() { return 0 }
  function exit() {
    bridge.emitExit()
    throw new Error('__dsb_dry_exit__')
  }
  function require() {
    throw new TypeError('require is not available inside a Script; use tools and inputs.')
  }

  const consoleProxy = Object.freeze({
    log: noop,
    info: noop,
    debug: noop,
    warn: noop,
    error: noop,
  })

  const globals = {
    tools: toolsProxy,
    inputs: inputsProxy,
    text: noop,
    console: consoleProxy,
    image: noop,
    notify: noop,
    exit,
    setTimeout: noopTimer,
    setInterval: noopTimer,
    clearTimeout: noop,
    clearInterval: noop,
    require,
  }

  for (const name of Object.keys(globals)) {
    Object.defineProperty(globalThis, name, {
      value: globals[name],
      writable: false,
      enumerable: true,
      configurable: false,
    })
  }
})`

function toGuestHandle(ctx, value, budget = null) {
  if (value === null) return ctx.null
  if (value === undefined) return ctx.undefined
  const t = typeof value
  if (t === 'boolean') return value ? ctx.true : ctx.false
  if (t === 'number') {
    const h = ctx.newNumber(value)
    if (ctx.typeof(h) !== 'number') {
      h.dispose()
      throw new RangeError('out of memory')
    }
    return h
  }
  if (t === 'string') {
    if (budget !== null) {
      budget.remaining -= value.length + 32
      if (budget.remaining < 0) throw new RangeError('out of memory')
    }
    const h = ctx.newString(value)
    if (ctx.typeof(h) !== 'string') {
      h.dispose()
      throw new RangeError('out of memory')
    }
    return h
  }

  if (Array.isArray(value)) {
    if (budget !== null) {
      budget.remaining -= 48 + value.length * 8
      if (budget.remaining < 0) throw new RangeError('out of memory')
    }
    const arr = ctx.newArray()
    if (ctx.typeof(arr) !== 'object') {
      arr.dispose()
      throw new RangeError('out of memory')
    }
    const assertArrayLen = expected => {
      const lenH = ctx.getProp(arr, 'length')
      let ok = false
      try {
        ok = ctx.typeof(lenH) === 'number' && ctx.getNumber(lenH) === expected
      } finally {
        lenH.dispose()
      }
      if (!ok) throw new RangeError('out of memory')
    }
    try {
      for (let i = 0; i < value.length; i++) {
        const child = toGuestHandle(ctx, value[i], budget)
        try {
          ctx.setProp(arr, i, child)
        } finally {
          child.dispose()
        }
        if (((i + 1) & 2047) === 0) assertArrayLen(i + 1)
      }
      if (value.length > 0) assertArrayLen(value.length)
      return arr
    } catch (err) {
      arr.dispose()
      throw err
    }
  }

  if (t === 'object') {
    const keys = Object.keys(value)
    if (budget !== null) {
      budget.remaining -= 48 + keys.length * 32
      if (budget.remaining < 0) throw new RangeError('out of memory')
    }
    const obj = ctx.newObject()
    if (ctx.typeof(obj) !== 'object') {
      obj.dispose()
      throw new RangeError('out of memory')
    }
    const assertPropStored = propKey => {
      const checkH = ctx.getProp(obj, propKey)
      let ok = false
      try {
        const kt = ctx.typeof(checkH)
        ok = kt !== 'undefined' && kt !== 'unknown'
      } finally {
        checkH.dispose()
      }
      if (!ok) throw new RangeError('out of memory')
    }
    try {
      let stored = 0
      let lastKey = null
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i]
        if (value[k] === undefined) continue
        if (budget !== null) {
          budget.remaining -= k.length
          if (budget.remaining < 0) throw new RangeError('out of memory')
        }
        const keyH = ctx.newString(k)
        if (ctx.typeof(keyH) !== 'string') {
          keyH.dispose()
          throw new RangeError('out of memory')
        }
        let child
        try {
          child = toGuestHandle(ctx, value[k], budget)
          ctx.setProp(obj, keyH, child)
        } finally {
          child?.dispose()
          keyH.dispose()
        }
        stored += 1
        lastKey = k
        if ((stored & 1023) === 0) assertPropStored(lastKey)
      }
      if (lastKey !== null) assertPropStored(lastKey)
      return obj
    } catch (err) {
      obj.dispose()
      throw err
    }
  }

  return ctx.undefined
}

function makeBridgeErrorHandle(ctx, kind, message) {
  return toGuestHandle(ctx, { __dsbErr: true, kind, message })
}

function runEvaluation(quickjs, frame, onDone) {
  const scriptOrigin = typeof frame.scriptOrigin === 'string' && frame.scriptOrigin.length > 0
    ? frame.scriptOrigin
    : 'script.js'
  const limits = frame.limits && typeof frame.limits === 'object' ? frame.limits : {}
  const heapBytes = Number.isFinite(limits.heapBytes) && limits.heapBytes > 0 ? limits.heapBytes : DEFAULT_HEAP_BYTES
  const stackBytes = Number.isFinite(limits.stackBytes) && limits.stackBytes > 0 ? limits.stackBytes : DEFAULT_STACK_BYTES
  const maxInflightCalls = Number.isFinite(limits.maxInflightCalls) && limits.maxInflightCalls > 0
    ? limits.maxInflightCalls
    : MAX_INFLIGHT_CALLS
  const maxInflightInputBytes = Number.isFinite(limits.maxInflightInputBytes) && limits.maxInflightInputBytes > 0
    ? limits.maxInflightInputBytes
    : MAX_INFLIGHT_INPUT_BYTES
  const stepCpuMs = Number.isFinite(limits.cpuMs) && limits.cpuMs > 0 ? limits.cpuMs : 0

  const rt = quickjs.newRuntime()
  rt.setMemoryLimit(heapBytes)
  rt.setMaxStackSize(stackBytes)
  const ctx = rt.newContext()

  let interrupted = false
  let cpuTimedOut = false
  let cpuDeadline = 0
  let oomTriggered = false
  let exited = false
  let ended = false
  let callSeq = 0
  let settledCount = 0
  let lastSettled = null
  let inFlightCount = 0
  let inFlightInputBytes = 0
  let timerSeq = 0
  let lastHeldElsewhere = Number.isFinite(frame.heldElsewhere) && frame.heldElsewhere > 0 ? frame.heldElsewhere : 0

  const pendingCalls = new Map()
  const activeTimers = new Map()
  let mainPromiseHandle = null
  let helpers = null

  function clearAllTimers() {
    for (const entry of activeTimers.values()) {
      if (entry.isInterval) clearInterval(entry.handle)
      else clearTimeout(entry.handle)
      entry.fnHandle.dispose()
    }
    activeTimers.clear()
  }

  function disposeEval() {
    if (ended) return
    ended = true
    clearAllTimers()
    rt.removeInterruptHandler()
    rt.setMemoryLimit(-1)

    for (const entry of pendingCalls.values()) {
      entry.deferred.dispose()
    }
    pendingCalls.clear()

    if (mainPromiseHandle) {
      mainPromiseHandle.dispose()
      mainPromiseHandle = null
    }
    if (helpers) {
      helpers.registerExecuteResult.dispose()
      helpers.makeError.dispose()
      helpers.isArray.dispose()
      helpers.isError.dispose()
      helpers.isNull.dispose()
      helpers.isSame.dispose()
      helpers = null
    }

    ctx.dispose()
    rt.dispose()
    onDone()
  }

  function callBoolHelper(helperFn, ...args) {
    const res = ctx.callFunction(helperFn, ctx.undefined, ...args)
    if (res.error) {
      res.error.dispose()
      return false
    }
    const out = ctx.dump(res.value) === true
    res.value.dispose()
    return out
  }

  function isNullHandle(handle) {
    if (helpers) return callBoolHelper(helpers.isNull, handle)
    return ctx.dump(handle) === null
  }

  function isSameHandle(a, b) {
    if (helpers) return callBoolHelper(helpers.isSame, a, b)
    return false
  }

  function fromGuestHandle(handle, ancestors = []) {
    const t = ctx.typeof(handle)
    if (t === 'undefined' || t === 'function' || t === 'symbol') return undefined
    if (t === 'boolean') return ctx.dump(handle) === true
    if (t === 'number') {
      const n = ctx.getNumber(handle)
      return Number.isFinite(n) ? n : null
    }
    if (t === 'string') return ctx.getString(handle)
    if (t === 'bigint') throw new TypeError('Cannot serialize BigInt value')

    if (isNullHandle(handle)) return null

    for (let i = 0; i < ancestors.length; i++) {
      if (isSameHandle(ancestors[i], handle)) {
        throw new TypeError('Cannot serialize circular structure')
      }
    }

    ancestors.push(handle)
    try {
      const toJsonProp = ctx.getProp(handle, 'toJSON')
      const hasToJson = ctx.typeof(toJsonProp) === 'function'
      if (hasToJson) {
        const convertedRes = ctx.callFunction(toJsonProp, handle)
        toJsonProp.dispose()
        if (convertedRes.error) {
          const msg = readErrorMessage(convertedRes.error)
          convertedRes.error.dispose()
          throw new TypeError(`toJSON() threw: ${msg}`)
        }
        const converted = convertedRes.value
        try {
          if (!isSameHandle(converted, handle)) {
            return fromGuestHandle(converted, ancestors)
          }
        } finally {
          converted.dispose()
        }
      } else {
        toJsonProp.dispose()
      }

      if (helpers && callBoolHelper(helpers.isError, handle)) {
        const nameH = ctx.getProp(handle, 'name')
        let msgH
        try {
          msgH = ctx.getProp(handle, 'message')
          const name = ctx.typeof(nameH) === 'string' ? ctx.getString(nameH) : 'Error'
          const message = ctx.typeof(msgH) === 'string' ? ctx.getString(msgH) : String(ctx.dump(msgH) ?? '')
          return { name, message }
        } finally {
          msgH?.dispose()
          nameH.dispose()
        }
      }

      if (helpers && callBoolHelper(helpers.isArray, handle)) {
        const lenH = ctx.getProp(handle, 'length')
        let len = 0
        try {
          len = ctx.typeof(lenH) === 'number' ? ctx.getNumber(lenH) : 0
        } finally {
          lenH.dispose()
        }
        const out = []
        for (let i = 0; i < len; i++) {
          const itemH = ctx.getProp(handle, i)
          try {
            const val = fromGuestHandle(itemH, ancestors)
            out.push(val === undefined ? null : val)
          } finally {
            itemH.dispose()
          }
        }
        return out
      }

      const namesRes = ctx.getOwnPropertyNames(
        handle,
        GetOwnPropertyNamesFlags.JS_GPN_STRING_MASK | GetOwnPropertyNamesFlags.JS_GPN_ENUM_ONLY,
      )
      if (namesRes.error) {
        namesRes.error.dispose()
        return {}
      }
      const keyHandles = namesRes.value
      const out = {}
      try {
        for (let i = 0; i < keyHandles.length; i++) {
          const k = ctx.getString(keyHandles[i])
          const valH = ctx.getProp(handle, k)
          try {
            const val = fromGuestHandle(valH, ancestors)
            if (val !== undefined) {
              Object.defineProperty(out, k, {
                value: val,
                writable: true,
                enumerable: true,
                configurable: true,
              })
            }
          } finally {
            valH.dispose()
          }
        }
      } finally {
        for (let i = 0; i < keyHandles.length; i++) keyHandles[i].dispose()
      }
      return out
    } finally {
      ancestors.pop()
    }
  }

  function readErrorMessage(errHandle) {
    if (ctx.typeof(errHandle) === 'object' && !isNullHandle(errHandle)) {
      const msgH = ctx.getProp(errHandle, 'message')
      const msg = ctx.typeof(msgH) === 'string' ? ctx.getString(msgH) : ''
      msgH.dispose()
      if (msg) return msg
    }
    return String(ctx.dump(errHandle) ?? 'Unknown error')
  }

  function extractErrorInfo(errHandle) {
    // Lift limits before reading error properties so OOM/interrupt cannot block diagnostics.
    rt.removeInterruptHandler()
    rt.setMemoryLimit(-1)

    let name = ''
    let rawMessage = ''
    let stack = ''
    let toolUseId

    if (ctx.typeof(errHandle) === 'object' && !isNullHandle(errHandle)) {
      const nameH = ctx.getProp(errHandle, 'name')
      const msgH = ctx.getProp(errHandle, 'message')
      const stackH = ctx.getProp(errHandle, 'stack')
      const idH = ctx.getProp(errHandle, 'toolUseId')

      if (ctx.typeof(nameH) === 'string') name = ctx.getString(nameH)
      if (ctx.typeof(msgH) === 'string') rawMessage = ctx.getString(msgH)
      if (ctx.typeof(stackH) === 'string') stack = ctx.getString(stackH)
      if (ctx.typeof(idH) === 'string') toolUseId = ctx.getString(idH)

      nameH.dispose()
      msgH.dispose()
      stackH.dispose()
      idH.dispose()
    } else {
      rawMessage = String(ctx.dump(errHandle) ?? '')
    }

    let origin = 'program'
    if (oomTriggered || /out of memory/i.test(rawMessage)) {
      origin = 'memory'
    } else if (interrupted || /interrupted/i.test(rawMessage)) {
      origin = 'interrupted'
    }

    let message = rawMessage
    if (origin === 'memory') {
      message = 'out of memory'
    } else if (origin === 'interrupted') {
      message = cpuTimedOut
        ? `Script CPU step limit exceeded (${stepCpuMs} ms)`
        : (rawMessage || 'Execution interrupted')
    } else if (name && name !== 'Error' && name !== 'InternalError' && !rawMessage.startsWith(`${name}:`)) {
      message = rawMessage ? `${name}: ${rawMessage}` : name
    }

    const position = parsePositionFromStack(stack, scriptOrigin)
    const error = { origin, message: message || 'Unknown error' }
    if (position) error.position = position
    if (lastSettled) error.settled = lastSettled
    if (toolUseId) error.toolUseId = toolUseId
    if (origin === 'memory' && lastHeldElsewhere > 0) error.heldElsewhere = lastHeldElsewhere
    return error
  }

  function finishWithError(errHandle) {
    if (ended) {
      if (errHandle?.alive) errHandle.dispose()
      return
    }
    if (exited) {
      if (errHandle?.alive) errHandle.dispose()
      disposeEval()
      return
    }
    let error
    try {
      error = extractErrorInfo(errHandle)
    } finally {
      if (errHandle?.alive) errHandle.dispose()
    }
    writeFrame({ type: 'error', error })
    disposeEval()
  }

  function finishWithHostError(origin, message) {
    if (ended) return
    const error = { origin, message }
    if (lastSettled) error.settled = lastSettled
    if (origin === 'memory' && lastHeldElsewhere > 0) error.heldElsewhere = lastHeldElsewhere
    writeFrame({ type: 'error', error })
    disposeEval()
  }

  function withStepCpuBudget(fn) {
    if (stepCpuMs > 0) cpuDeadline = Date.now() + stepCpuMs
    try {
      return fn()
    } finally {
      cpuDeadline = 0
    }
  }

  function checkMainPromise() {
    if (ended || !mainPromiseHandle) return
    if (exited) {
      disposeEval()
      return
    }

    const state = ctx.getPromiseState(mainPromiseHandle)
    if (state.type === 'pending') {
      if (oomTriggered) {
        finishWithHostError('memory', 'out of memory')
      } else if (cpuTimedOut) {
        finishWithHostError('interrupted', `Script CPU step limit exceeded (${stepCpuMs} ms)`)
      } else if (interrupted) {
        finishWithHostError('interrupted', 'Execution cancelled')
      }
      return
    }

    if (state.type === 'rejected') {
      const errH = state.error
      try {
        finishWithError(errH)
      } finally {
        if (errH.alive) errH.dispose()
      }
      return
    }

    const valH = state.value
    let returnValue
    try {
      returnValue = fromGuestHandle(valH)
    } catch (err) {
      valH.dispose()
      finishWithHostError('program', err.message || String(err))
      return
    }
    valH.dispose()

    if (returnValue !== undefined) {
      const { skeleton, slots, buffers } = liftStringSlots(returnValue)
      const header = {
        type: 'done',
        hasReturn: true,
        slotTarget: 'returnValue',
        returnValue: skeleton,
      }
      if (slots.length > 0) header.slots = slots
      if (lastSettled) header.settled = lastSettled
      writeFrame(header, buffers)
    } else {
      const header = { type: 'done', hasReturn: false }
      if (lastSettled) header.settled = lastSettled
      writeFrame(header)
    }
    disposeEval()
  }

  function pumpJobs() {
    if (ended) return
    if (cpuTimedOut) {
      finishWithHostError('interrupted', `Script CPU step limit exceeded (${stepCpuMs} ms)`)
      return
    }
    const jobRes = withStepCpuBudget(() => rt.executePendingJobs())
    if (jobRes.error) {
      const errH = jobRes.error
      try {
        finishWithError(errH)
      } finally {
        if (errH.alive) errH.dispose()
      }
      return
    }
    checkMainPromise()
  }

  let nextMemCheckAt = Date.now() + MEM_CHECK_INTERVAL_MS

  // QuickJS-ng WASM lacks malloc_usable_size, so rt.setMemoryLimit() only caps single
  // allocations; time-throttled dumpMemoryUsage() enforces cumulative heapBytes with
  // zero QuickJSHandle allocations inside the interrupt handler.
  rt.setInterruptHandler(() => {
    if (interrupted || exited) return true
    const now = Date.now()
    if (cpuDeadline > 0 && now >= cpuDeadline) {
      cpuTimedOut = true
      interrupted = true
      return true
    }
    if (heapBytes > 0 && now >= nextMemCheckAt) {
      nextMemCheckAt = now + MEM_CHECK_INTERVAL_MS
      if (readMemoryUsedBytes(rt) > heapBytes) {
        oomTriggered = true
        return true
      }
    }
    return false
  })

  // Build bridge object and initialize guest globals via bootstrap function.
  const bridgeObj = ctx.newObject()

  const callToolFn = ctx.newFunction('callTool', (toolNameH, pathH, labelH, inputH, stackH) => {
    if (ended || exited) return ctx.undefined
    if (inFlightCount >= maxInflightCalls) {
      return makeBridgeErrorHandle(ctx, 'RangeError', `Too many concurrent tool calls (limit: ${maxInflightCalls})`)
    }

    const toolName = ctx.getString(toolNameH)
    const path = fromGuestHandle(pathH)
    const label = ctx.getString(labelH)
    const callSiteStack = stackH && ctx.typeof(stackH) === 'string' ? ctx.getString(stackH) : ''

    let input
    try {
      input = inputH === undefined || ctx.typeof(inputH) === 'undefined' ? {} : fromGuestHandle(inputH)
    } catch (err) {
      return makeBridgeErrorHandle(ctx, 'TypeError', err.message || String(err))
    }

    let lifted
    try {
      lifted = liftStringSlots(input)
    } catch (err) {
      return makeBridgeErrorHandle(ctx, 'TypeError', err.message || String(err))
    }

    let inputBytes = Buffer.byteLength(JSON.stringify(lifted.skeleton ?? null), 'utf8')
    for (let i = 0; i < lifted.buffers.length; i++) inputBytes += lifted.buffers[i].length
    if (inFlightInputBytes + inputBytes > maxInflightInputBytes) {
      return makeBridgeErrorHandle(
        ctx,
        'RangeError',
        `In-flight tool input size (${inFlightInputBytes + inputBytes} bytes) exceeds limit (${maxInflightInputBytes} bytes)`,
      )
    }

    const id = `call_${++callSeq}`
    const deferred = ctx.newPromise()
    inFlightCount++
    inFlightInputBytes += inputBytes
    pendingCalls.set(id, { deferred, label, toolName, inputBytes, callSiteStack })

    const header = {
      type: 'tool_call',
      id,
      toolName,
      path,
      slotTarget: 'input',
      input: lifted.skeleton,
    }
    if (lifted.slots.length > 0) header.slots = lifted.slots
    writeFrame(header, lifted.buffers)

    return deferred.handle
  })
  ctx.setProp(bridgeObj, 'callTool', callToolFn)
  callToolFn.dispose()

  const emitTextFn = ctx.newFunction('emitText', (valH, isExecH) => {
    if (ended || exited) return ctx.undefined
    const isExec = isExecH !== undefined && ctx.dump(isExecH) === true
    let val
    try {
      val = valH === undefined ? undefined : fromGuestHandle(valH)
    } catch (err) {
      return makeBridgeErrorHandle(ctx, 'TypeError', err.message || String(err))
    }
    const sanitized = omitImageData(val)
    const { skeleton, slots, buffers } = liftStringSlots(sanitized)
    const header = {
      type: 'text',
      slotTarget: 'value',
      value: skeleton,
    }
    if (isExec) header.render = 'execute'
    if (slots.length > 0) header.slots = slots
    writeFrame(header, buffers)
    return ctx.undefined
  })
  ctx.setProp(bridgeObj, 'emitText', emitTextFn)
  emitTextFn.dispose()

  const emitConsoleFn = ctx.newFunction('emitConsole', (itemsH) => {
    if (ended || exited) return ctx.undefined
    let items
    try {
      items = fromGuestHandle(itemsH)
    } catch (err) {
      return makeBridgeErrorHandle(ctx, 'TypeError', err.message || String(err))
    }
    const cleaned = Array.isArray(items) ? items.map(item => formatConsoleValue(omitImageData(item))) : []
    const joined = cleaned.join(' ')
    const { skeleton, slots, buffers } = liftStringSlots(joined)
    const header = {
      type: 'text',
      slotTarget: 'value',
      value: skeleton,
    }
    if (slots.length > 0) header.slots = slots
    writeFrame(header, buffers)
    return ctx.undefined
  })
  ctx.setProp(bridgeObj, 'emitConsole', emitConsoleFn)
  emitConsoleFn.dispose()

  const emitImageFn = ctx.newFunction('emitImage', (valH) => {
    if (ended || exited) return ctx.undefined
    let val
    try {
      val = valH === undefined ? undefined : fromGuestHandle(valH)
    } catch (err) {
      return makeBridgeErrorHandle(ctx, 'TypeError', err.message || String(err))
    }
    const checked = validateAndNormalizeImage(val)
    if (checked.error) {
      return makeBridgeErrorHandle(ctx, 'TypeError', checked.error)
    }
    const { skeleton, slots, buffers } = liftStringSlots(checked.image)
    const header = {
      type: 'image',
      slotTarget: 'value',
      value: skeleton,
    }
    if (slots.length > 0) header.slots = slots
    writeFrame(header, buffers)
    return ctx.undefined
  })
  ctx.setProp(bridgeObj, 'emitImage', emitImageFn)
  emitImageFn.dispose()

  const emitNotifyFn = ctx.newFunction('emitNotify', (msgH) => {
    if (ended || exited) return ctx.undefined
    const message = ctx.getString(msgH)
    const { skeleton, slots, buffers } = liftStringSlots(message)
    const header = {
      type: 'notify',
      slotTarget: 'message',
      message: skeleton,
    }
    if (slots.length > 0) header.slots = slots
    writeFrame(header, buffers)
    return ctx.undefined
  })
  ctx.setProp(bridgeObj, 'emitNotify', emitNotifyFn)
  emitNotifyFn.dispose()

  const emitExitFn = ctx.newFunction('emitExit', () => {
    if (ended || exited) return ctx.undefined
    exited = true
    clearAllTimers()
    const header = { type: 'exit' }
    if (lastSettled) header.settled = lastSettled
    writeFrame(header)
    return ctx.undefined
  })
  ctx.setProp(bridgeObj, 'emitExit', emitExitFn)
  emitExitFn.dispose()

  const setTimerFn = ctx.newFunction('setTimer', (fnH, delayH, isIntervalH) => {
    if (ended || exited) return ctx.newNumber(0)
    if (activeTimers.size >= MAX_TIMERS) {
      return makeBridgeErrorHandle(ctx, 'RangeError', `Too many active timers (limit: ${MAX_TIMERS})`)
    }
    const delayMs = ctx.getNumber(delayH)
    const isInterval = ctx.dump(isIntervalH) === true
    const id = ++timerSeq
    const dupFn = fnH.dup()

    const fire = () => {
      if (ended || exited || interrupted) return
      // Keep an invocation-scoped handle alive if the callback calls clearInterval(id) or exit().
      const invokeFn = isInterval ? dupFn.dup() : dupFn
      if (!isInterval) {
        activeTimers.delete(id)
      }
      const callRes = withStepCpuBudget(() => ctx.callFunction(invokeFn, ctx.undefined))
      if (!ended && invokeFn.alive) invokeFn.dispose()
      if (callRes.error) {
        const errH = callRes.error
        try {
          finishWithError(errH)
        } finally {
          if (errH.alive) errH.dispose()
        }
        return
      }
      if (callRes.value.alive) callRes.value.dispose()
      pumpJobs()
    }

    const handle = isInterval ? setInterval(fire, delayMs) : setTimeout(fire, delayMs)
    activeTimers.set(id, { handle, isInterval, fnHandle: dupFn })
    return ctx.newNumber(id)
  })
  ctx.setProp(bridgeObj, 'setTimer', setTimerFn)
  setTimerFn.dispose()

  const clearTimerFn = ctx.newFunction('clearTimer', (idH) => {
    if (idH === undefined || ctx.typeof(idH) !== 'number') return ctx.undefined
    const id = ctx.getNumber(idH)
    const entry = activeTimers.get(id)
    if (!entry) return ctx.undefined
    activeTimers.delete(id)
    if (entry.isInterval) clearInterval(entry.handle)
    else clearTimeout(entry.handle)
    entry.fnHandle.dispose()
    return ctx.undefined
  })
  ctx.setProp(bridgeObj, 'clearTimer', clearTimerFn)
  clearTimerFn.dispose()

  let configHandle
  try {
    const remaining = heapBytes > 0 ? Math.max(0, heapBytes - readMemoryUsedBytes(rt)) : Infinity
    configHandle = toGuestHandle(ctx, {
      bindings: Array.isArray(frame.bindings) ? frame.bindings : [],
      inputs: frame.inputs && typeof frame.inputs === 'object' ? frame.inputs : {},
      maxTimerDelayMs: MAX_TIMER_DELAY_MS,
    }, Number.isFinite(remaining) ? { remaining } : null)
    if (heapBytes > 0 && readMemoryUsedBytes(rt) > heapBytes) {
      configHandle.dispose()
      throw new RangeError('out of memory')
    }
  } catch (err) {
    bridgeObj.dispose()
    const msg = err?.message || 'Failed to transfer script config'
    const isOom = /out of memory/i.test(msg)
    finishWithHostError(isOom ? 'memory' : 'runtime', isOom ? 'out of memory' : msg)
    return null
  }

  let bootEval
  try {
    bootEval = ctx.evalCode(BOOTSTRAP_SOURCE, '<sandbox-bootstrap>')
  } catch (err) {
    bridgeObj.dispose()
    configHandle.dispose()
    const msg = err?.message || 'Failed to evaluate sandbox bootstrap'
    const isOom = /out of memory/i.test(msg)
    finishWithHostError(isOom ? 'memory' : 'runtime', isOom ? 'out of memory' : msg)
    return null
  }
  if (bootEval.error) {
    const errH = bootEval.error
    bridgeObj.dispose()
    configHandle.dispose()
    try {
      finishWithError(errH)
    } finally {
      if (errH.alive) errH.dispose()
    }
    return null
  }
  const bootFn = bootEval.value
  let bootCall
  try {
    bootCall = ctx.callFunction(bootFn, ctx.undefined, bridgeObj, configHandle)
  } catch (err) {
    bootFn.dispose()
    bridgeObj.dispose()
    configHandle.dispose()
    const msg = err?.message || 'Failed to initialize sandbox bootstrap'
    const isOom = /out of memory/i.test(msg)
    finishWithHostError(isOom ? 'memory' : 'runtime', isOom ? 'out of memory' : msg)
    return null
  }
  bootFn.dispose()
  bridgeObj.dispose()
  configHandle.dispose()

  if (bootCall.error) {
    const errH = bootCall.error
    try {
      finishWithError(errH)
    } finally {
      if (errH.alive) errH.dispose()
    }
    return null
  }

  const helperObj = bootCall.value
  helpers = {
    registerExecuteResult: ctx.getProp(helperObj, 'registerExecuteResult'),
    makeError: ctx.getProp(helperObj, 'makeError'),
    isArray: ctx.getProp(helperObj, 'isArray'),
    isError: ctx.getProp(helperObj, 'isError'),
    isNull: ctx.getProp(helperObj, 'isNull'),
    isSame: ctx.getProp(helperObj, 'isSame'),
  }
  helperObj.dispose()

  writeFrame({ type: 'started' })

  // Defer user code by one immediate turn so the 'started' frame flushes even if user code spins.
  setImmediate(() => {
    if (ended) return
    if (interrupted) {
      finishWithHostError('interrupted', 'Execution cancelled')
      return
    }
    const wrapped = `(async () => {\n${String(frame.code ?? '')}\n})()`
    const evalRes = withStepCpuBudget(() => ctx.evalCode(wrapped, scriptOrigin))
    if (evalRes.error) {
      const errH = evalRes.error
      try {
        finishWithError(errH)
      } finally {
        if (errH.alive) errH.dispose()
      }
      return
    }
    mainPromiseHandle = evalRes.value
    pumpJobs()
  })

  return {
    handleToolResult(msg) {
      if (ended || exited) return
      if (Number.isFinite(msg.heldElsewhere) && msg.heldElsewhere >= 0) {
        lastHeldElsewhere = msg.heldElsewhere
      }
      const entry = pendingCalls.get(msg.id)
      if (!entry) return
      pendingCalls.delete(msg.id)
      inFlightCount = Math.max(0, inFlightCount - 1)
      inFlightInputBytes = Math.max(0, inFlightInputBytes - entry.inputBytes)
      lastSettled = { label: entry.label, ordinal: ++settledCount }

      if (msg.isError) {
        let errText
        if (typeof msg.value === 'string') {
          errText = msg.value
        } else if (msg.value && typeof msg.value === 'object' && typeof msg.value.message === 'string') {
          errText = msg.value.message
        } else {
          errText = msg.value !== undefined ? JSON.stringify(msg.value) : 'Tool call failed'
        }
        const fullMsg = `${entry.label}: ${errText}`
        let kindH
        let msgH
        let stackH
        let idH
        let transferErr = null
        try {
          kindH = ctx.newString('Error')
          msgH = ctx.newString(fullMsg)
          stackH = ctx.newString(entry.callSiteStack || '')
          idH = ctx.newString(msg.id)
          const errRes = ctx.callFunction(helpers.makeError, ctx.undefined, kindH, msgH, stackH, idH)
          if (errRes.error) {
            errRes.error.dispose()
            const fallbackErr = ctx.newError(fullMsg)
            try {
              entry.deferred.reject(fallbackErr)
            } finally {
              fallbackErr.dispose()
            }
          } else {
            try {
              entry.deferred.reject(errRes.value)
            } finally {
              errRes.value.dispose()
            }
          }
        } catch (err) {
          transferErr = err
        } finally {
          kindH?.dispose()
          msgH?.dispose()
          stackH?.dispose()
          idH?.dispose()
          entry.deferred.dispose()
        }
        if (transferErr) {
          const errMsg = transferErr?.message || 'Failed to transfer tool error'
          const isOom = /out of memory/i.test(errMsg)
          finishWithHostError(isOom ? 'memory' : 'runtime', isOom ? 'out of memory' : errMsg)
          return
        }
      } else {
        let valH
        try {
          const remaining = heapBytes > 0 ? Math.max(0, heapBytes - readMemoryUsedBytes(rt)) : Infinity
          valH = toGuestHandle(ctx, msg.value, Number.isFinite(remaining) ? { remaining } : null)
          if (heapBytes > 0 && readMemoryUsedBytes(rt) > heapBytes) {
            valH.dispose()
            throw new RangeError('out of memory')
          }
        } catch (err) {
          entry.deferred.dispose()
          const errMsg = err?.message || 'Failed to transfer tool result'
          const isOom = /out of memory/i.test(errMsg)
          finishWithHostError(isOom ? 'memory' : 'runtime', isOom ? 'out of memory' : errMsg)
          return
        }
        let resolveErr = null
        try {
          if (msg.isExecuteResult && msg.value !== null && typeof msg.value === 'object') {
            const regRes = ctx.callFunction(helpers.registerExecuteResult, ctx.undefined, valH)
            if (regRes.error) regRes.error.dispose()
            else regRes.value.dispose()
          }
          entry.deferred.resolve(valH)
        } catch (err) {
          resolveErr = err
        } finally {
          valH.dispose()
          entry.deferred.dispose()
        }
        if (resolveErr) {
          const errMsg = resolveErr?.message || 'Failed to resolve tool result'
          const isOom = /out of memory/i.test(errMsg)
          finishWithHostError(isOom ? 'memory' : 'runtime', isOom ? 'out of memory' : errMsg)
          return
        }
      }

      pumpJobs()
    },
    cancel() {
      if (ended) return
      interrupted = true
      if (!exited) {
        finishWithHostError('interrupted', 'Execution cancelled')
      }
    },
    abortOnDisconnect() {
      if (!ended) disposeEval()
    },
  }
}

function runDryRunEvaluation(quickjs, frame, onDone) {
  const scriptOrigin = typeof frame.scriptOrigin === 'string' && frame.scriptOrigin.length > 0
    ? frame.scriptOrigin
    : 'script.js'
  const limits = frame.limits && typeof frame.limits === 'object' ? frame.limits : {}
  const timeoutMs = Number.isFinite(frame.timeoutMs) && frame.timeoutMs > 0
    ? frame.timeoutMs
    : DEFAULT_DRY_RUN_TIMEOUT_MS
  const heapBytes = Number.isFinite(limits.heapBytes) && limits.heapBytes > 0
    ? limits.heapBytes
    : DEFAULT_DRY_RUN_HEAP_BYTES
  const stackBytes = Number.isFinite(limits.stackBytes) && limits.stackBytes > 0
    ? limits.stackBytes
    : DEFAULT_STACK_BYTES
  const maxRecordedCalls = Number.isFinite(limits.maxRecordedCalls) && limits.maxRecordedCalls > 0
    ? limits.maxRecordedCalls
    : DEFAULT_DRY_RUN_MAX_CALLS

  const rt = quickjs.newRuntime()
  rt.setMemoryLimit(heapBytes)
  rt.setMaxStackSize(stackBytes)
  const ctx = rt.newContext()

  const recordedCalls = []
  const unboundCalls = []
  let ended = false
  let exited = false
  let interrupted = false
  let timedOut = false
  let oomTriggered = false
  let deadline = Date.now() + timeoutMs
  let mainPromiseHandle = null

  function disposeDryRun() {
    if (ended) return
    ended = true
    rt.removeInterruptHandler()
    rt.setMemoryLimit(-1)
    if (mainPromiseHandle) {
      mainPromiseHandle.dispose()
      mainPromiseHandle = null
    }
    ctx.dispose()
    rt.dispose()
    onDone()
  }

  function sendDryResult(payload) {
    if (ended) return
    writeFrame({
      type: 'dry_run_result',
      ...payload,
      recordedCalls,
      unboundCalls,
    })
    disposeDryRun()
  }

  function readDryErrorMessage(errHandle) {
    rt.removeInterruptHandler()
    rt.setMemoryLimit(-1)
    try {
      if (ctx.typeof(errHandle) === 'object') {
        const msgH = ctx.getProp(errHandle, 'message')
        const msg = ctx.typeof(msgH) === 'string' ? ctx.getString(msgH) : ''
        msgH.dispose()
        if (msg) return msg
      }
      return String(ctx.dump(errHandle) ?? 'Dry-run error')
    } catch {
      return 'Dry-run error'
    }
  }

  function readStringArray(arrHandle) {
    const out = []
    if (!arrHandle || ctx.typeof(arrHandle) !== 'object') return out
    const lenH = ctx.getProp(arrHandle, 'length')
    const len = ctx.typeof(lenH) === 'number' ? ctx.getNumber(lenH) : 0
    lenH.dispose()
    for (let i = 0; i < len; i++) {
      const itemH = ctx.getProp(arrHandle, i)
      if (ctx.typeof(itemH) === 'string') out.push(ctx.getString(itemH))
      itemH.dispose()
    }
    return out
  }

  let nextMemCheckAt = Date.now() + MEM_CHECK_INTERVAL_MS

  rt.setInterruptHandler(() => {
    if (interrupted || exited) return true
    const now = Date.now()
    if (now >= deadline) {
      timedOut = true
      return true
    }
    if (heapBytes > 0 && now >= nextMemCheckAt) {
      nextMemCheckAt = now + MEM_CHECK_INTERVAL_MS
      if (readMemoryUsedBytes(rt) > heapBytes) {
        oomTriggered = true
        return true
      }
    }
    return false
  })

  const bridgeObj = ctx.newObject()

  const recordCallFn = ctx.newFunction('recordCall', (toolNameH, pathH, inputJsonH, rawArgTypeH, argCountH, stackH) => {
    if (ended || exited) return ctx.undefined
    if (recordedCalls.length >= maxRecordedCalls) return ctx.undefined

    const toolName = ctx.getString(toolNameH)
    const path = readStringArray(pathH)
    const rawArgType = ctx.typeof(rawArgTypeH) === 'string' ? ctx.getString(rawArgTypeH) : 'undefined'
    const argCount = ctx.typeof(argCountH) === 'number' ? ctx.getNumber(argCountH) : 0
    const callSiteStack = stackH && ctx.typeof(stackH) === 'string' ? ctx.getString(stackH) : ''
    const pos = parsePositionFromStack(callSiteStack, scriptOrigin)

    let input = { value: undefined, tainted: false, taintedPaths: [] }
    if (inputJsonH && ctx.typeof(inputJsonH) === 'string') {
      try {
        const parsed = JSON.parse(ctx.getString(inputJsonH))
        if (parsed && typeof parsed === 'object') {
          input = {
            value: parsed.value,
            tainted: Boolean(parsed.tainted),
            taintedPaths: Array.isArray(parsed.taintedPaths) ? parsed.taintedPaths : [],
          }
        }
      } catch {
        input = { value: TAINT_SENTINEL, tainted: true, taintedPaths: [] }
      }
    }

    const entry = {
      path,
      dotPath: path.join('.'),
      toolName,
      input,
      rawArgType,
      argCount,
    }
    if (pos) {
      entry.line = pos.line
      entry.column = pos.column
    }
    recordedCalls.push(entry)
    return ctx.undefined
  })
  ctx.setProp(bridgeObj, 'recordCall', recordCallFn)
  recordCallFn.dispose()

  const recordUnboundFn = ctx.newFunction('recordUnbound', (pathH, stackH) => {
    if (ended || exited) return ctx.undefined
    if (unboundCalls.length >= maxRecordedCalls) return ctx.undefined

    const path = readStringArray(pathH)
    const callSiteStack = stackH && ctx.typeof(stackH) === 'string' ? ctx.getString(stackH) : ''
    const pos = parsePositionFromStack(callSiteStack, scriptOrigin)
    const entry = {
      path,
      dotPath: path.join('.'),
      unbound: true,
    }
    if (pos) {
      entry.line = pos.line
      entry.column = pos.column
    }
    unboundCalls.push(entry)
    return ctx.undefined
  })
  ctx.setProp(bridgeObj, 'recordUnbound', recordUnboundFn)
  recordUnboundFn.dispose()

  const emitExitFn = ctx.newFunction('emitExit', () => {
    exited = true
    return ctx.undefined
  })
  ctx.setProp(bridgeObj, 'emitExit', emitExitFn)
  emitExitFn.dispose()

  let configHandle
  try {
    const remaining = heapBytes > 0 ? Math.max(0, heapBytes - readMemoryUsedBytes(rt)) : Infinity
    configHandle = toGuestHandle(ctx, {
      bindings: Array.isArray(frame.bindings) ? frame.bindings : [],
      inputs: frame.inputs && typeof frame.inputs === 'object' ? frame.inputs : {},
      taintSentinelJson: JSON.stringify(TAINT_SENTINEL),
    }, Number.isFinite(remaining) ? { remaining } : null)
    if (heapBytes > 0 && readMemoryUsedBytes(rt) > heapBytes) {
      configHandle.dispose()
      throw new RangeError('out of memory')
    }
  } catch (err) {
    bridgeObj.dispose()
    const msg = err?.message || 'Failed to transfer dry-run config'
    const isOom = /out of memory/i.test(msg)
    sendDryResult({
      ok: false,
      truncated: true,
      reason: isOom ? 'memory' : 'error',
      ...(isOom ? {} : { error: msg }),
    })
    return null
  }

  let bootEval
  try {
    bootEval = ctx.evalCode(DRY_RUN_BOOTSTRAP_SOURCE, '<dry-run-bootstrap>')
  } catch (err) {
    bridgeObj.dispose()
    configHandle.dispose()
    const msg = err?.message || 'Failed to evaluate dry-run bootstrap'
    const isOom = /out of memory/i.test(msg)
    sendDryResult({
      ok: false,
      truncated: true,
      reason: isOom ? 'memory' : 'error',
      ...(isOom ? {} : { error: msg }),
    })
    return null
  }
  if (bootEval.error) {
    const errH = bootEval.error
    bridgeObj.dispose()
    configHandle.dispose()
    const msg = readDryErrorMessage(errH)
    errH.dispose()
    sendDryResult({ ok: false, truncated: true, reason: /out of memory/i.test(msg) ? 'memory' : 'error', error: msg })
    return null
  }
  const bootFn = bootEval.value
  let bootCall
  try {
    bootCall = ctx.callFunction(bootFn, ctx.undefined, bridgeObj, configHandle)
  } catch (err) {
    bootFn.dispose()
    bridgeObj.dispose()
    configHandle.dispose()
    const msg = err?.message || 'Failed to initialize dry-run bootstrap'
    const isOom = /out of memory/i.test(msg)
    sendDryResult({
      ok: false,
      truncated: true,
      reason: isOom ? 'memory' : 'error',
      ...(isOom ? {} : { error: msg }),
    })
    return null
  }
  bootFn.dispose()
  bridgeObj.dispose()
  configHandle.dispose()

  if (bootCall.error) {
    const errH = bootCall.error
    const msg = readDryErrorMessage(errH)
    errH.dispose()
    sendDryResult({ ok: false, truncated: true, reason: /out of memory/i.test(msg) ? 'memory' : 'error', error: msg })
    return null
  }
  bootCall.value.dispose()

  setImmediate(() => {
    if (ended) return
    if (interrupted) {
      sendDryResult({ ok: false, truncated: true, reason: 'cancelled' })
      return
    }
    deadline = Date.now() + timeoutMs

    const wrapped = `(async () => {\n${String(frame.code ?? '')}\n})()`
    const evalRes = ctx.evalCode(wrapped, scriptOrigin)
    if (evalRes.error) {
      const errH = evalRes.error
      const msg = readDryErrorMessage(errH)
      errH.dispose()
      if (exited) {
        sendDryResult({ ok: true, truncated: false })
      } else if (timedOut) {
        sendDryResult({ ok: false, truncated: true, reason: 'timeout' })
      } else if (oomTriggered || /out of memory/i.test(msg)) {
        sendDryResult({ ok: false, truncated: true, reason: 'memory' })
      } else if (interrupted) {
        sendDryResult({ ok: false, truncated: true, reason: 'cancelled' })
      } else {
        sendDryResult({ ok: false, truncated: true, reason: 'error', error: msg })
      }
      return
    }

    mainPromiseHandle = evalRes.value
    const jobRes = rt.executePendingJobs()
    if (jobRes.error) {
      const errH = jobRes.error
      const msg = readDryErrorMessage(errH)
      errH.dispose()
      if (exited) {
        sendDryResult({ ok: true, truncated: false })
      } else if (timedOut) {
        sendDryResult({ ok: false, truncated: true, reason: 'timeout' })
      } else if (oomTriggered || /out of memory/i.test(msg)) {
        sendDryResult({ ok: false, truncated: true, reason: 'memory' })
      } else if (interrupted) {
        sendDryResult({ ok: false, truncated: true, reason: 'cancelled' })
      } else {
        sendDryResult({ ok: false, truncated: true, reason: 'error', error: msg })
      }
      return
    }

    if (exited) {
      sendDryResult({ ok: true, truncated: false })
      return
    }

    const state = ctx.getPromiseState(mainPromiseHandle)
    if (state.type === 'fulfilled') {
      state.value.dispose()
      sendDryResult({ ok: true, truncated: false })
      return
    }

    if (state.type === 'rejected') {
      const errH = state.error
      const msg = readDryErrorMessage(errH)
      errH.dispose()
      if (exited) {
        sendDryResult({ ok: true, truncated: false })
      } else if (timedOut) {
        sendDryResult({ ok: false, truncated: true, reason: 'timeout' })
      } else if (oomTriggered || /out of memory/i.test(msg)) {
        sendDryResult({ ok: false, truncated: true, reason: 'memory' })
      } else if (interrupted) {
        sendDryResult({ ok: false, truncated: true, reason: 'cancelled' })
      } else {
        sendDryResult({ ok: false, truncated: true, reason: 'error', error: msg })
      }
      return
    }

    // Promise stayed pending with no real async I/O in dry-run (e.g., setTimeout wait).
    const reason = timedOut
      ? 'timeout'
      : oomTriggered
        ? 'memory'
        : interrupted
          ? 'cancelled'
          : 'pending'
    sendDryResult({ ok: false, truncated: true, reason })
  })

  return {
    handleToolResult() {},
    cancel() {
      if (ended) return
      interrupted = true
      sendDryResult({ ok: false, truncated: true, reason: 'cancelled' })
    },
    abortOnDisconnect() {
      if (!ended) disposeDryRun()
    },
  }
}

async function main() {
  const quickjs = await newQuickJSWASMModuleFromVariant(variant)
  let activeEval = null

  const reader = createFrameReader({
    onFrame(frame) {
      if (frame.type === 'eval') {
        if (activeEval) {
          writeFrame({
            type: 'error',
            error: { origin: 'runtime', message: 'Worker already has an active evaluation' },
          })
          return
        }
        activeEval = runEvaluation(quickjs, frame, () => {
          activeEval = null
        })
        return
      }

      if (frame.type === 'dry_run') {
        if (activeEval) {
          writeFrame({
            type: 'dry_run_result',
            ok: false,
            truncated: true,
            reason: 'busy',
            error: 'Worker already has an active evaluation',
            recordedCalls: [],
            unboundCalls: [],
          })
          return
        }
        activeEval = runDryRunEvaluation(quickjs, frame, () => {
          activeEval = null
        })
        return
      }

      if (frame.type === 'tool_result') {
        if (activeEval) activeEval.handleToolResult(frame)
        return
      }

      if (frame.type === 'cancel') {
        if (activeEval) activeEval.cancel()
        return
      }
    },
    onError(err) {
      writeFrame({
        type: 'error',
        error: { origin: 'runtime', message: `IPC protocol error: ${err.message}` },
      })
      if (activeEval) activeEval.abortOnDisconnect()
      process.exit(1)
    },
  })

  process.stdin.on('data', chunk => reader.push(chunk))
  process.stdin.on('end', () => {
    if (activeEval) activeEval.abortOnDisconnect()
    process.exit(0)
  })
  process.stdin.on('error', () => {
    if (activeEval) activeEval.abortOnDisconnect()
    process.exit(0)
  })
  process.stdout.on('error', () => {
    if (activeEval) activeEval.abortOnDisconnect()
    process.exit(0)
  })

  writeFrame({ type: 'ready', protocolVersion: PROTOCOL_VERSION })
}

main().catch(err => {
  try {
    writeFrame({
      type: 'error',
      error: { origin: 'runtime', message: err?.message || String(err) },
    })
  } catch {}
  process.exit(1)
})
