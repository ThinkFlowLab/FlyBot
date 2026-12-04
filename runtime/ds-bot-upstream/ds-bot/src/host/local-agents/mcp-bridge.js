import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const BUNDLED_MCP_STDIO = join(dirname(fileURLToPath(import.meta.url)), 'mcp-stdio.js')
const extractedBridges = new Map()

// Electron's ASAR reader does not span external CLI processes spawned by Node:
// extract the bridge once per process into a private 0700 temp directory.
export function stdioBridgePath(source = BUNDLED_MCP_STDIO) {
  if (!/\.asar[\\/]/u.test(source)) return source
  const cached = extractedBridges.get(source)
  if (cached !== undefined && existsSync(cached)) return cached
  const dir = mkdtempSync(join(tmpdir(), 'dsb-mcp-'))
  try { chmodSync(dir, 0o700) } catch {}
  const target = join(dir, 'mcp-stdio.mjs')
  writeFileSync(target, readFileSync(source), { flag: 'wx', mode: 0o600 })
  extractedBridges.set(source, target)
  process.once('exit', () => { try { rmSync(dir, { recursive: true, force: true }) } catch {} })
  return target
}
