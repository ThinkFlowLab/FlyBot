// Loads the MCP client bundle the way the running DSH installation resolves it:
// installation-first through `@deepseek-ai/dsh-app-boot`'s `resolveBundleDir`,
// then the profile's own copy. Keeping one loader for connectors, capabilities,
// and plugins clears a rejected load so a transient failure never poisons retry.
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

export const MCP_CLIENT = '@deepseek-ai/dsh-mcp-client'
const APP_BOOT = '@deepseek-ai/dsh-app-boot'
const ENTRY_CONDITIONS = new Set(['node', 'import', 'default'])

const unwrap = (loader, exports) => loader?.unwrapExports?.(exports) ?? exports?.default ?? exports

async function loadAppBoot(loader) {
  try {
    const exports = await loader.import(APP_BOOT)
    const appBoot = loader?.unwrapExports?.(exports) ?? exports?.default ?? exports
    if (appBoot !== undefined && appBoot !== null) return appBoot
  } catch { /* fall through to the plain import outside a Cordis loader */ }
  try {
    return await import(APP_BOOT)
  } catch {
    return null
  }
}

function resolveConditionalTarget(target, conditions) {
  if (typeof target === 'string') return target
  if (target === null || target === undefined) return undefined
  if (Array.isArray(target)) {
    for (const item of target) {
      const resolved = resolveConditionalTarget(item, conditions)
      if (resolved !== undefined) return resolved
    }
    return undefined
  }
  if (typeof target !== 'object') return undefined
  for (const [condition, value] of Object.entries(target)) {
    if (!conditions.has(condition)) continue
    const resolved = resolveConditionalTarget(value, conditions)
    if (resolved !== undefined) return resolved
  }
  return undefined
}

function resolveRootExport(exportsField, conditions = ENTRY_CONDITIONS) {
  if (typeof exportsField === 'string') return exportsField
  if (exportsField === null || typeof exportsField !== 'object') return undefined
  if (Array.isArray(exportsField)) return resolveConditionalTarget(exportsField, conditions)
  const hasSubpaths = Object.keys(exportsField).some(key => key.startsWith('.'))
  if (hasSubpaths) {
    if (!Object.hasOwn(exportsField, '.')) return undefined
    return resolveConditionalTarget(exportsField['.'], conditions)
  }
  return resolveConditionalTarget(exportsField, conditions)
}

function resolvePackageEntry(packageDir) {
  const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'))
  const relativeEntry = manifest.exports !== undefined
    ? resolveRootExport(manifest.exports)
    : (typeof manifest.main === 'string' && manifest.main !== '' ? manifest.main : 'index.js')
  if (typeof relativeEntry !== 'string' || relativeEntry === '') {
    throw new Error(`The installed ${MCP_CLIENT} package has no usable root export.`)
  }
  const root = realpathSync(packageDir)
  const entryPath = resolve(root, relativeEntry)
  if (!statSync(entryPath).isFile()) {
    throw new Error(`The installed ${MCP_CLIENT} entry is not a file: ${relativeEntry}`)
  }
  const realEntry = realpathSync(entryPath)
  const rel = relative(root, realEntry)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`The installed ${MCP_CLIENT} entry escapes the package directory: ${relativeEntry}`)
  }
  return realEntry
}

async function loadInstalledMcpClient(ctx, loader) {
  const profile = ctx?.get?.('profileContext')
  if (profile === undefined || profile === null
    || typeof profile.installAnchor !== 'string' || profile.installAnchor.trim() === ''
    || typeof profile.dir !== 'string' || profile.dir.trim() === '') return undefined
  const appBoot = await loadAppBoot(loader)
  if (typeof appBoot?.resolveBundleDir !== 'function') return undefined
  let packageDir
  try {
    packageDir = appBoot.resolveBundleDir('dsh', MCP_CLIENT, profile.installAnchor, profile.dir)
  } catch {
    return undefined
  }
  if (typeof packageDir !== 'string' || packageDir === '') return undefined
  const entryPath = resolvePackageEntry(packageDir)
  const mod = await import(pathToFileURL(entryPath).href)
  return { plugin: unwrap(loader, mod) }
}

export function createMcpClientLoader(ctx, { unavailableError = 'This DSH cannot load MCP plugins.' } = {}) {
  let cached
  return () => {
    if (cached !== undefined) return cached
    const pending = (async () => {
      const loader = ctx?.get?.('loader')
      if (typeof loader?.import !== 'function') throw new Error(unavailableError)
      const installed = await loadInstalledMcpClient(ctx, loader)
      if (installed !== undefined) return installed.plugin
      const mod = await loader.import(MCP_CLIENT)
      return unwrap(loader, mod)
    })()
    cached = pending
    pending.catch(() => {
      if (cached === pending) cached = undefined
    })
    return pending
  }
}
