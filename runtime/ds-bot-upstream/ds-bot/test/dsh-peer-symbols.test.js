import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { compareSemver, parseSemver } from '../src/shared/semver.js'

// Each entry is a package whose symbols this plugin imports, the first release that ships them, and
// the place the import lives. The plugin needs that release or newer; below it the import resolves
// to a copy without the symbol (#3246's family of failures, not its exact symptom).
const NEEDED_SYMBOLS = [
  {
    pkg: '@deepseek-ai/dsh-llm',
    symbol: 'createSystemMessage',
    first: '0.1.5-alpha.1',
    usedIn: 'src/host/parts.js',
  },
  {
    pkg: '@deepseek-ai/dsh-tools',
    symbol: 'ToolBatchExecutionError',
    first: '0.2.2-alpha.2',
    usedIn: 'code-mode.js',
  },
]

const here = dirname(fileURLToPath(import.meta.url))
const readJson = path => JSON.parse(readFileSync(path, 'utf8'))
const peers = () => readJson(join(here, '..', 'package.json')).peerDependencies
const harnessDshVersion = () => readJson(join(here, '..', 'dev', 'harness', 'package.json')).dependencies['@deepseek-ai/dsh']

// The only shape this rule allows is a lower bound: `">=x.y.z"` or `">=x.y.z-pre"`.
const lowerBound = (range) => {
  const match = /^>=\s*(.+)$/u.exec(String(range).trim())
  return match === null ? null : parseSemver(match[1])?.clean ?? null
}

for (const { pkg, symbol, first, usedIn } of NEEDED_SYMBOLS) {
  test(`${pkg} carries a lower bound that ships ${symbol}`, () => {
    const range = peers()[pkg]
    assert.notEqual(
      range,
      '*',
      `${pkg} must not be "*": semver matches no prerelease with it, so an install falls back to the stale latest tag`,
    )
    const bound = lowerBound(range)
    assert.notEqual(bound, null, `expected a ">=<version>" range for ${pkg}, got ${JSON.stringify(range)}`)
    assert.ok(
      compareSemver(bound, first) >= 0,
      `${bound} is older than ${first}, the first release that ships ${symbol} (imported by ${usedIn})`,
    )
    const pinned = parseSemver(harnessDshVersion())?.clean ?? null
    assert.equal(bound, pinned, `raise ${pkg} and dev/harness/package.json together: one source of truth for the DSH version`)
  })
}
