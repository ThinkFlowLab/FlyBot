// Runtime stylesheet installer for DS Bot (separated from styles.js so callers
// that only install dynamic or lazy styles never pull SHELL_CSS / CONVERSATION_CSS
// into the desktop cold-start JavaScript bundle).
import { scaleCss } from './css-scale.js'

const PLUGIN_ID = 'ds-bot'

// The user's own stylesheet (appearance.js) stays after every DS Bot sheet, so a rule of
// theirs wins over one of ours with the same specificity, as "loaded last" promises.
let lastSheet = null

// Corners and text sizes follow the appearance (css-scale.js); the theme and the
// appearance sheets hold no such sizes, and the user's own stylesheet is kept as written.
export function installStyles(text, tag) {
  const style = document.createElement('style')
  style.dataset.dshBot = tag
  style.dataset.plugin = PLUGIN_ID
  style.textContent = scaleCss(text)
  document.head.appendChild(style)
  if (lastSheet?.isConnected) document.head.appendChild(lastSheet)
  return style
}

export function installLastStyles(tag) {
  const style = document.createElement('style')
  style.dataset.dshBot = tag
  style.dataset.plugin = PLUGIN_ID
  document.head.appendChild(style)
  lastSheet = style
  return style
}

// Shell chrome only exposes hashed CSS-module classes (`hem6sG_footArea`,
// `_bubble_12mhf_1`), so the overrides above match on name fragments. Substring
// attribute selectors bypass the style engine's class index, and ~20 of them made
// every style recalc about ten times slower. Rewrite each one into the exact class
// names defined by the loaded stylesheets; keep the substring form when none match.
const FRAGMENT_SELECTOR = /\[class\*="(_[\w-]+)"\]/g
const CLASS_TOKEN = /\.((?:\\.|[\w-])+)/g

function sheetClassNames(sheet) {
  const names = []
  const visit = (rules) => {
    for (const rule of rules) {
      if (rule.selectorText) for (const match of rule.selectorText.matchAll(CLASS_TOKEN)) names.push(match[1])
      if (rule.cssRules) visit(rule.cssRules)
    }
  }
  try { visit(sheet.cssRules) } catch { /* cross-origin sheet */ }
  return names
}

function compileFragmentSelectors(text, names) {
  const compiled = new Map()
  return text.replace(FRAGMENT_SELECTOR, (whole, fragment) => {
    if (!compiled.has(fragment)) {
      const exact = []
      for (const name of names) if (name.includes(fragment)) exact.push(`.${name}`)
      compiled.set(fragment, exact.length ? `:is(${exact.join(',')})` : whole)
    }
    return compiled.get(fragment)
  })
}

const compiledEntries = new Set()
const sheetCache = new WeakMap()
let headObserver = null
let headTimer = 0
let headLoadAttached = false

function collectSheetNames() {
  const names = new Set()
  for (const sheet of document.styleSheets) {
    if (sheet.ownerNode?.dataset?.dshBot) continue
    let list = sheetCache.get(sheet)
    if (!list) { list = sheetClassNames(sheet); sheetCache.set(sheet, list) }
    for (const name of list) names.add(name)
  }
  return names
}

function flushCompiledStyles(onlyMissing = false) {
  let names = null
  for (const entry of compiledEntries) {
    if (entry.disposed) continue
    if (!entry.style.isConnected) document.head.appendChild(entry.style)
    if (onlyMissing || !entry.needsCompile) continue
    if (names === null) names = collectSheetNames()
    const next = compileFragmentSelectors(entry.text, names)
    if (entry.style.textContent !== next) entry.style.textContent = next
  }
}

const scheduleCompiledFlush = () => {
  clearTimeout(headTimer)
  headTimer = setTimeout(() => flushCompiledStyles(false), 120)
}

const onStyleLinkLoad = (event) => {
  if (event.target instanceof HTMLLinkElement) scheduleCompiledFlush()
}

function syncHeadWatchers() {
  if (compiledEntries.size === 0) {
    headObserver?.disconnect()
    headObserver = null
    if (headLoadAttached) {
      document.removeEventListener('load', onStyleLinkLoad, true)
      headLoadAttached = false
    }
    clearTimeout(headTimer)
    return
  }
  if (headObserver === null) {
    const shell = node => node?.dataset?.dshBot === undefined
    headObserver = new MutationObserver((records) => {
      let missing = false
      let shellChanged = false
      for (const record of records) {
        for (const removed of record.removedNodes) {
          for (const entry of compiledEntries) {
            if (entry.style === removed) { missing = true; break }
          }
          if (shell(removed)) shellChanged = true
        }
        for (const added of record.addedNodes) {
          if (shell(added)) shellChanged = true
        }
      }
      if (missing) flushCompiledStyles(true)
      if (shellChanged && [...compiledEntries].some(entry => entry.needsCompile)) scheduleCompiledFlush()
    })
    headObserver.observe(document.head, { childList: true })
  }
  const anyCompile = [...compiledEntries].some(entry => entry.needsCompile)
  if (anyCompile && !headLoadAttached) {
    document.addEventListener('load', onStyleLinkLoad, true)
    headLoadAttached = true
  } else if (!anyCompile && headLoadAttached) {
    document.removeEventListener('load', onStyleLinkLoad, true)
    headLoadAttached = false
  }
}

export function installCompiledStyles(source, tag) {
  const text = scaleCss(source)
  const needsCompile = /\[class\*="_[\w-]+"\]/.test(text)
  const style = installStyles(needsCompile ? '' : text, tag)
  const entry = { style, text, needsCompile, disposed: false }
  compiledEntries.add(entry)
  if (needsCompile) {
    const next = compileFragmentSelectors(text, collectSheetNames())
    if (style.textContent !== next) style.textContent = next
  }
  syncHeadWatchers()
  return () => {
    entry.disposed = true
    compiledEntries.delete(entry)
    syncHeadWatchers()
    style.remove()
  }
}
