import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { compareSemver, parseSemver } from '../src/shared/semver.js'

// `@deepseek-ai/dsh-typert-protocol` 0.1.2-alpha.2 is the first release that exports `RemoteError`
// (0.1.1-rc.2 and earlier ship no `lib/types/remote-error.js`). Below it a plugin that imports the
// class resolves a copy without it and fails to activate (#3246).
const FIRST_WITH_REMOTE_ERROR = '0.1.2-alpha.2'

const here = dirname(fileURLToPath(import.meta.url))
const readJson = path => JSON.parse(readFileSync(path, 'utf8'))
const peerRange = () => readJson(join(here, '..', 'package.json')).peerDependencies['@deepseek-ai/dsh-typert-protocol']
const harnessDshVersion = () => readJson(join(here, '..', 'dev', 'harness', 'package.json')).dependencies['@deepseek-ai/dsh']

// The only shape this rule allows is a lower bound: `">=x.y.z"` or `">=x.y.z-pre"`.
const lowerBound = (range) => {
  const match = /^>=\s*(.+)$/u.exec(String(range).trim())
  return match === null ? null : parseSemver(match[1])?.clean ?? null
}

test('the typert-protocol peer is a lower bound, not "*"', () => {
  const range = peerRange()
  assert.notEqual(
    range,
    '*',
    'the peer must not be "*": semver matches no prerelease with it, so an install falls back to the stale latest tag (#3246)',
  )
  assert.notEqual(lowerBound(range), null, `expected a ">=<version>" range, got ${JSON.stringify(range)}`)
})

test('the lower bound is at least the first release that exports RemoteError', () => {
  const bound = lowerBound(peerRange())
  // `compareSemver` answers 0 for an unparsable version, so a `"*"` peer would pass this test by
  // accident; the shape is asserted here as well so this line stands on its own.
  assert.notEqual(bound, null, 'expected a ">=<version>" range to compare against the first release with RemoteError')
  assert.ok(
    compareSemver(bound, FIRST_WITH_REMOTE_ERROR) >= 0,
    `${bound} is older than ${FIRST_WITH_REMOTE_ERROR}, the first release with RemoteError`,
  )
})

test('the lower bound tracks the DSH version the test harness pins', () => {
  const bound = lowerBound(peerRange())
  const pinned = parseSemver(harnessDshVersion())?.clean ?? null
  assert.equal(bound, pinned, 'raise the peer bound and dev/harness/package.json together: one source of truth for the DSH version')
})
