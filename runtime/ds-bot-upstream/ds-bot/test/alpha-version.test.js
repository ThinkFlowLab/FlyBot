import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  computeNextAlphaVersion,
  findLatestAlphaTag,
  formatAlphaSourceMarker,
  parseAlphaSourceSha,
  parseAlphaVersion,
  parseStableVersion,
  stampAlphaVersion,
} from '../../scripts/alpha-version.mjs'

describe('scripts/alpha-version.mjs', () => {
  it('computes the next semantic alpha tag monotonically ahead of the latest stable release', () => {
    const first = computeNextAlphaVersion('v0.4.6', ['v0.4.5', 'v0.4.6'])
    assert.deepEqual(first, {
      version: '0.4.7-alpha.1',
      tag: 'v0.4.7-alpha.1',
      targetStable: '0.4.7',
      number: 1,
      rolledOver: false,
      baseStableTag: 'v0.4.6',
      latestAlphaTag: null,
    })

    const next = computeNextAlphaVersion('v0.4.6', [
      'v0.4.6',
      'v0.4.7-alpha.1',
      'v0.4.7-alpha.2',
      'v0.4.7-alpha.10',
    ])
    assert.equal(next.version, '0.4.7-alpha.11')
    assert.equal(next.tag, 'v0.4.7-alpha.11')
    assert.equal(next.latestAlphaTag, 'v0.4.7-alpha.10')

    // Once v0.4.7 promotes to main, the next Alpha rolls cleanly to v0.4.8-alpha.1.
    const rolled = computeNextAlphaVersion('v0.4.7', [
      'v0.4.6',
      'v0.4.7-alpha.1',
      'v0.4.7-alpha.11',
      'v0.4.7',
    ])
    assert.equal(rolled.version, '0.4.8-alpha.1')
    assert.equal(rolled.targetStable, '0.4.8')
    assert.equal(rolled.rolledOver, false)
    assert.equal(rolled.latestAlphaTag, 'v0.4.7-alpha.11')
  })

  it('rolls forward to the next patch core when alpha.98 is reached and rejects invalid inputs', () => {
    assert.equal(parseStableVersion('v0.4.7-alpha.1'), null)
    assert.equal(parseAlphaVersion('v0.4.7'), null)
    assert.throws(() => computeNextAlphaVersion('nightly', []), /Invalid main stable tag/u)

    const overflow = computeNextAlphaVersion('v0.4.6', ['v0.4.7-alpha.98'])
    assert.equal(overflow.version, '0.4.8-alpha.1')
    assert.equal(overflow.rolledOver, true)
    const afterOverflow = computeNextAlphaVersion('v0.4.6', ['v0.4.7-alpha.98', 'v0.4.8-alpha.1'])
    assert.equal(afterOverflow.version, '0.4.8-alpha.2')
    assert.equal(afterOverflow.rolledOver, true)

    assert.throws(() => stampAlphaVersion('0.4.7-alpha.99'), /Android versionCode/u)
  })

  it('formats and parses alpha-source markers safely', () => {
    const sha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
    const marker = formatAlphaSourceMarker(sha)
    assert.equal(marker, `<!-- alpha-source: ${sha} -->`)
    assert.equal(parseAlphaSourceSha(`Header\n${marker}\nBody`), sha)
    assert.equal(parseAlphaSourceSha('no marker'), null)
    assert.throws(() => formatAlphaSourceMarker('not-a-sha'), /Invalid commit SHA/u)
  })

  it('finds the highest semver alpha tag regardless of input order', () => {
    assert.equal(
      findLatestAlphaTag(['v0.4.7-alpha.2', 'v0.4.8-alpha.1', 'v0.4.7-alpha.10', 'v0.4.8']),
      'v0.4.8-alpha.1',
    )
  })

  it('stamps ds-bot and app manifests + lockfiles in place without touching other files', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'dsb-alpha-stamp-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    mkdirSync(join(dir, 'ds-bot'), { recursive: true })
    mkdirSync(join(dir, 'app'), { recursive: true })
    writeFileSync(join(dir, 'ds-bot', 'package.json'), JSON.stringify({ name: 'ds-bot', version: '0.4.6' }, null, 2))
    writeFileSync(join(dir, 'ds-bot', 'package-lock.json'), JSON.stringify({ version: '0.4.6', packages: { '': { version: '0.4.6' } } }, null, 2))
    writeFileSync(join(dir, 'app', 'package.json'), JSON.stringify({ name: 'ds-bot-app', version: '0.4.6' }, null, 2))
    writeFileSync(join(dir, 'app', 'package-lock.json'), JSON.stringify({
      version: '0.4.6',
      packages: {
        '': { version: '0.4.6' },
        'node_modules/ds-bot': { version: '0.4.6' },
        '../ds-bot': { version: '0.4.6' },
      },
    }, null, 2))

    const res = stampAlphaVersion('0.4.7-alpha.2', dir)
    assert.deepEqual(res, { version: '0.4.7-alpha.2', tag: 'v0.4.7-alpha.2' })
    assert.equal(JSON.parse(readFileSync(join(dir, 'ds-bot', 'package.json'), 'utf8')).version, '0.4.7-alpha.2')
    assert.equal(JSON.parse(readFileSync(join(dir, 'ds-bot', 'package-lock.json'), 'utf8')).packages[''].version, '0.4.7-alpha.2')
    assert.equal(JSON.parse(readFileSync(join(dir, 'app', 'package.json'), 'utf8')).version, '0.4.7-alpha.2')
    const appLock = JSON.parse(readFileSync(join(dir, 'app', 'package-lock.json'), 'utf8'))
    assert.equal(appLock.version, '0.4.7-alpha.2')
    assert.equal(appLock.packages['node_modules/ds-bot'].version, '0.4.7-alpha.2')
    assert.equal(appLock.packages['../ds-bot'].version, '0.4.7-alpha.2')
  })
})
