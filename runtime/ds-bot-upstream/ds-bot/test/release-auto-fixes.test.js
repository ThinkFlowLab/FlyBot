import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  analyzeGitReleaseRange,
  applyReleaseBodyMarkers,
  closeMissedIssuesOnMain,
  collectClosingIssuesForRelease,
  collectMergedPrNumbersFromGit,
  extractEffectiveClosingIssueNumbers,
  extractMilestoneFixesIssues,
  extractPrClosingIssueNumbers,
  reconcileAutoFixesBlock,
  reconcileMilestoneFixesBlock,
  resolvePrTextAtMerge,
  resolveRemoteBranchTip,
  stripGeneratedFixesBlocks,
  verifyCandidateIssuesInRange,
  verifyMilestoneFixesAdditions,
} from '../../scripts/release-auto-fixes.mjs'

function makeTempGitRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-auto-fixes-'))
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
  }
  const git = (args) => {
    const res = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], {
      cwd: dir,
      encoding: 'utf8',
      env: gitEnv,
    })
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`)
    return res.stdout.trim()
  }
  git(['init', '-b', 'main'])
  git(['config', 'user.email', 'test@example.com'])
  git(['config', 'user.name', 'Test User'])
  writeFileSync(join(dir, 'README.md'), 'init\n')
  git(['add', '.'])
  git(['commit', '-m', 'chore: init'])
  const baseSha = git(['rev-parse', 'HEAD'])
  git(['update-ref', 'refs/remotes/origin/main', baseSha])
  return { dir, git, baseSha }
}

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(payload),
  }
}

/**
 * Helper to build a realistic GitHub GraphQL pullRequest fixture node matching the
 * live schema returned by `https://api.github.com/graphql`.
 */
function makeGraphqlPr({
  number,
  merged = true,
  mergedAt = '2026-12-18T00:00:00Z',
  baseRefName = 'dev',
  mergeCommitSha,
  repo = 'Fei-Craft/DS-Bot',
  title = 'fix: sample',
  body = '',
  lastEditedAt = null,
  timelineNodes = [],
  timelineHasNextPage = false,
  timelinePages = null,
  editPages = null,
}) {
  return {
    number,
    merged,
    mergedAt,
    baseRefName,
    baseRepository: { nameWithOwner: repo },
    mergeCommit: mergeCommitSha ? { oid: mergeCommitSha } : null,
    title,
    body,
    lastEditedAt,
    timelineItems: timelinePages
      ? timelinePages[0]
      : {
        pageInfo: { hasNextPage: timelineHasNextPage, endCursor: timelineHasNextPage ? 't-cursor-1' : null },
        nodes: timelineNodes,
      },
    _timelinePages: timelinePages,
    _editPages: editPages,
  }
}

/**
 * Mock GraphQL endpoint responding to both batched `pr_<N>: pullRequest(number: N)`
 * queries and single-PR `userContentEdits` / `timelineItems` pagination queries.
 */
function handleGraphqlPrQuery(rawBody, prMap, { onBatchPrNumbers = null } = {}) {
  const { query, variables } = JSON.parse(rawBody)
  if (query.includes('userContentEdits')) {
    const pr = prMap[variables.number]
    const pages = pr?._editPages || [{ pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] }]
    const pageIdx = variables.after ? Number(String(variables.after).replace('e-cursor-', '')) : 0
    const page = pages[pageIdx] || { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] }
    return jsonResponse({ data: { repository: { pullRequest: { userContentEdits: page } } } })
  }
  if (!query.includes('pr_') && query.includes('timelineItems')) {
    const pr = prMap[variables.number]
    const pages = pr?._timelinePages || [{ pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] }]
    const pageIdx = variables.after ? Number(String(variables.after).replace('t-cursor-', '')) : 0
    const page = pages[pageIdx] || { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] }
    return jsonResponse({ data: { repository: { pullRequest: { timelineItems: page } } } })
  }
  const repository = {}
  const errors = []
  const requested = []
  for (const m of query.matchAll(/pr_(\d+):\s*pullRequest\(number:\s*(\d+)\)/gu)) {
    const num = Number(m[2])
    requested.push(num)
    const alias = `pr_${m[1]}`
    const fixture = prMap[num]
    if (!fixture) {
      repository[alias] = null
      errors.push({
        type: 'NOT_FOUND',
        path: ['repository', alias],
        message: `Could not resolve to a PullRequest with the number of ${num}.`,
      })
    } else {
      const { _editPages, _timelinePages, ...node } = fixture
      repository[alias] = node
    }
  }
  if (onBatchPrNumbers) onBatchPrNumbers(requested)
  return jsonResponse(errors.length > 0 ? { data: { repository }, errors } : { data: { repository } })
}

describe('release-auto-fixes', () => {
  it('filters negated phrases (EN/ZH) including coordinated follow-up verbs while preserving separate positive directives, plus code/quotes/reverts', () => {
    const text = [
      'Closes #101',
      'Fixes #102',
      'Partial slice only, does not close #3156 and does not fully fix #3352.',
      'This PR does not fix #3157 or close #3353.',
      'Does not fix #3158, close #3354, or resolve #3355.',
      'Does not fix #3159 or #3356 or auto-close #3357.',
      'Neither fixes #3160 nor closes #3358.',
      'Does not fix #3161 and resolve #3359.',
      'Does not fix #3162, nor does it close #3360.',
      'This PR does not fix #3163 or close #3361. Fixes #104.',
      'Does not fix #3164, but fixes #105.',
      'Does not fix #3165; resolves #106.',
      'Does not fix #3166, and closes #107.',
      'Does not fix #3167, fixes #108.',
      'Does not fix #3168',
      'Fixes #109',
      "Will not yet resolve #4000, doesn't close #4001. 暂不 close #4002 或 fix #4003、resolve #4004，本次 Fixes #110。",
      'Example in inline code: `Fixes #5001`',
      '```md',
      'Fixes #5002',
      '```',
      '~~~md',
      'Fixes #5006',
      '~~~',
      '<!-- Fixes #5003 -->',
      '> Fixes #5004',
      '',
      'Revert "fix: demo (Fixes #5005)"',
      'Revert "fix: truncated without closing quote (Fixes #5007)',
      'Reverts commit abcdef1234567.',
      'This reverts commit abcdef1234567.',
      'Fixes other/repo#6000',
      'Resolves Fei-Craft/DS-Bot#103',
    ].join('\n')

    assert.deepEqual(
      [...extractEffectiveClosingIssueNumbers(text, 'Fei-Craft/DS-Bot')].sort((a, b) => a - b),
      [101, 102, 103, 104, 105, 106, 107, 108, 109, 110],
    )
  })

  it('collects closing issues from commits and merged PR bodies while excluding reverted 2-parent merge PRs, side branches, Reverts commit format, and non-head PRs', async () => {
    const { dir, git, baseSha } = makeTempGitRepo()
    try {
      // 1. Standard merge commit into dev whose PR body holds `Fixes #3246`
      writeFileSync(join(dir, 'a.txt'), 'a\n')
      git(['add', '.'])
      git(['commit', '-m', 'Merge pull request #3299 from Fei-Craft/fix/peer\n\nfix: peer range'])
      const pr3299Sha = git(['rev-parse', 'HEAD'])

      // 2. Squash commit referencing PR #3801 whose PR body closes #3717 and negates #3156
      writeFileSync(join(dir, 'b.txt'), 'b\n')
      git(['add', '.'])
      git(['commit', '-m', 'fix(im): show_view tables (#3801)'])
      const pr3801Sha = git(['rev-parse', 'HEAD'])

      // 3. True 2-parent merge commit for PR #3629 whose side-branch commit says `Fixes #3475`,
      //    then reverted via a Merge Revert PR (#3670) using `Reverts commit <sha>` format!
      git(['checkout', '-b', 'feat/3629'])
      writeFileSync(join(dir, 'c.txt'), 'c\n')
      git(['add', '.'])
      git(['commit', '-m', 'feat: push schedule to im\n\nFixes #3475'])
      git(['checkout', 'main'])
      git(['merge', '--no-ff', 'feat/3629', '-m', 'Merge pull request #3629 from Fei-Craft/feat/3629\n\nfeat: schedule push'])
      const pr3629MergeSha = git(['rev-parse', 'HEAD'])

      git(['checkout', '-b', 'revert/3629'])
      git(['revert', '-m', '1', '--no-commit', pr3629MergeSha])
      git(['commit', '-m', `Revert "Merge pull request #3629 from Fei-Craft/feat/3629"\n\nReverts commit ${pr3629MergeSha}.`])
      git(['checkout', 'main'])
      git(['merge', '--no-ff', 'revert/3629', '-m', 'Merge pull request #3670 from Fei-Craft/revert/3629\n\nRevert "Merge pull request #3629"'])

      // 4. Commit referencing #9000 which actually belongs to a separate unmerged branch (not ancestor of HEAD)
      git(['checkout', '-b', 'other-branch', baseSha])
      writeFileSync(join(dir, 'other.txt'), 'other\n')
      git(['add', '.'])
      git(['commit', '-m', 'feat: separate branch'])
      const otherBranchSha = git(['rev-parse', 'HEAD'])
      git(['checkout', 'main'])

      writeFileSync(join(dir, 'd.txt'), 'd\n')
      git(['add', '.'])
      git(['commit', '-m', 'fix(coord): settle stranded work (#9000)\n\nFixes #3783\nDoes not close #3352'])

      assert.deepEqual(
        [...collectMergedPrNumbersFromGit({ baseRef: 'origin/main', headRef: 'HEAD', cwd: dir })].sort((a, b) => a - b),
        [3299, 3801, 9000],
      )

      const prFixtures = {
        3299: makeGraphqlPr({
          number: 3299,
          mergedAt: '2026-12-06T00:00:00Z',
          mergeCommitSha: pr3299Sha,
          title: 'fix: tighten peer range',
          body: 'Fixes #3246',
        }),
        3801: makeGraphqlPr({
          number: 3801,
          mergedAt: '2026-12-12T00:00:00Z',
          mergeCommitSha: pr3801Sha,
          title: 'fix(im): show_view tables',
          body: 'Closes #3717\n\nNote: partial work, does not close #3156 or fix #3157.',
        }),
        3629: makeGraphqlPr({
          number: 3629,
          mergedAt: '2026-12-10T00:00:00Z',
          mergeCommitSha: pr3629MergeSha,
          title: 'feat: schedule im push',
          body: 'Fixes #3475',
        }),
        9000: makeGraphqlPr({
          number: 9000,
          mergedAt: '2026-12-15T00:00:00Z',
          mergeCommitSha: otherBranchSha,
          title: 'feat: other branch',
          body: 'Fixes #9001',
        }),
      }

      const fetched = []
      const fetchImpl = async (url, init = {}) => {
        assert.ok(url.endsWith('/graphql'), `expected graphql url, got: ${url}`)
        return handleGraphqlPrQuery(init.body, prFixtures, {
          onBatchPrNumbers: (nums) => fetched.push(...nums),
        })
      }

      const result = await collectClosingIssuesForRelease({
        baseRef: 'origin/main',
        headRef: 'HEAD',
        repo: 'Fei-Craft/DS-Bot',
        token: 'fake-token',
        cwd: dir,
        extraIssues: [9999],
        fetchImpl,
      })

      assert.deepEqual(result.issues, [3246, 3717, 3783, 9999])
      assert.deepEqual(result.bySource.commits, [3783])
      assert.deepEqual(result.bySource.mergedPrs, [3246, 3717])
      assert.ok(!fetched.includes(3629), 'reverted merge PR #3629 must not be fetched')
      assert.ok(!fetched.includes(3670), 'merge revert PR #3670 must not be fetched')
      assert.ok(
        result.skippedPrs.some((s) => s.pr === 9000 && s.reason === 'not-in-head'),
        'PR merged on another branch must be skipped as not-in-head',
      )
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('idempotently reconciles standalone <!-- auto-fixes --> block without touching inline mentions', () => {
    const manualBody = '## Release v0.4.14\n\n- Fixes #3783\n- Syncs `<!-- auto-fixes -->` and `<!-- /auto-fixes -->` safely.\n'
    const first = reconcileAutoFixesBlock(manualBody, [3246, 3717, 3783])
    assert.match(first, /Syncs `<!-- auto-fixes -->` and `<!-- \/auto-fixes -->` safely\./u)
    assert.match(first, /\n<!-- auto-fixes -->\nFixes #3246\nFixes #3717\n<!-- \/auto-fixes -->\n$/u)
    assert.equal((first.match(/Fixes #3783/gu) || []).length, 1)

    const second = reconcileAutoFixesBlock(first, [3717, 3246, 3783])
    assert.equal(second, first)

    const cleared = reconcileAutoFixesBlock(first, [])
    assert.equal(cleared, manualBody)
  })

  it('prunes stale <!-- milestone-fixes --> entries once a pushed revert drops them from the verified set (P1-2)', async () => {
    const manual = '## Release v0.4.14 (daily)\n\n- Manual note: Fixes #3783 stays.\n\n<!-- daily-train -->'
    const body = `${manual}\n\n<!-- milestone-fixes -->\nFixes #481\n<!-- /milestone-fixes -->\n\n<!-- auto-fixes -->\nFixes #500\n<!-- /auto-fixes -->\n`
    assert.deepEqual(extractMilestoneFixesIssues(body), [481])

    // Still verified: milestone block untouched, auto-fixes never duplicates #481.
    const kept = reconcileAutoFixesBlock(body, [481, 500])
    assert.equal(kept, body)

    // Verified set shrinks from [481, 500] to []: both generated blocks vanish, manual text stays.
    const emptied = reconcileAutoFixesBlock(body, [])
    assert.equal(emptied, `${manual}\n`)
    assert.deepEqual(extractMilestoneFixesIssues(emptied), [])
    assert.deepEqual([...extractEffectiveClosingIssueNumbers(emptied, 'Fei-Craft/DS-Bot')], [3783])

    // Partial shrink keeps only still-verified milestone issues; timeline-verified milestone
    // issues passed via `milestoneIssues` are kept even when absent from the collected set.
    const multi = `${manual}\n\n<!-- milestone-fixes -->\nFixes #481\nFixes #482\nFixes #490\n<!-- /milestone-fixes -->\n`
    const partial = reconcileAutoFixesBlock(multi, [482], 'Fei-Craft/DS-Bot', { milestoneIssues: [490] })
    assert.equal(partial, `${manual}\n\n<!-- milestone-fixes -->\nFixes #482\nFixes #490\n<!-- /milestone-fixes -->\n`)
    assert.equal(reconcileMilestoneFixesBlock(partial, [482, 490]), partial)

    // End-to-end on a real git range: collected [481] -> [] after a revert is pushed.
    const { dir, git, baseSha } = makeTempGitRepo()
    try {
      writeFileSync(join(dir, 'fix.txt'), 'fix\n')
      git(['add', '.'])
      git(['commit', '-m', 'fix: milestone bug\n\nFixes #481'])
      const fixSha = git(['rev-parse', 'HEAD'])
      const noApi = async () => { throw new Error('no API call expected') }
      const before = await collectClosingIssuesForRelease({ baseRef: baseSha, headRef: fixSha, cwd: dir, token: 'fake-token', fetchImpl: noApi })
      assert.deepEqual(before.issues, [481])
      const firstBody = reconcileAutoFixesBlock(`${manual}\n\n<!-- milestone-fixes -->\nFixes #481\n<!-- /milestone-fixes -->\n`, before.issues)
      assert.deepEqual(extractMilestoneFixesIssues(firstBody), [481])

      git(['revert', '--no-edit', 'HEAD'])
      const headSha = git(['rev-parse', 'HEAD'])
      const after = await collectClosingIssuesForRelease({ baseRef: baseSha, headRef: headSha, cwd: dir, token: 'fake-token', fetchImpl: noApi })
      assert.deepEqual(after.issues, [])

      const timelineCalls = []
      const verified = await verifyCandidateIssuesInRange({
        issueNumbers: extractMilestoneFixesIssues(firstBody),
        collected: after,
        baseRef: baseSha,
        headRef: headSha,
        repo: 'Fei-Craft/DS-Bot',
        token: 'fake-token',
        cwd: dir,
        fetchImpl: async (url) => {
          timelineCalls.push(String(url))
          return new Response('[]', { status: 200 })
        },
      })
      assert.deepEqual([...verified], [])
      assert.ok(timelineCalls.some((u) => u.includes('/issues/481/timeline')))

      const secondBody = reconcileAutoFixesBlock(firstBody, after.issues, 'Fei-Craft/DS-Bot', { milestoneIssues: [...verified] })
      assert.equal(secondBody, `${manual}\n`)

      // CLI path used by release-auto-fixes.yml reconcile-pr.
      const inFile = join(dir, 'in.md')
      const outFile = join(dir, 'out.md')
      writeFileSync(inFile, firstBody)
      const cli = spawnSync(process.execPath, [
        join(import.meta.dirname, '../../scripts/release-auto-fixes.mjs'),
        '--mode', 'reconcile-body', '--body-file', inFile, '--out-file', outFile,
        '--issues', '', '--milestone-issues', '', '--repo', 'Fei-Craft/DS-Bot', '--json',
      ], { cwd: dir, encoding: 'utf8' })
      assert.equal(cli.status, 0, cli.stderr)
      assert.equal(JSON.parse(cli.stdout).changed, true)
      assert.deepEqual(JSON.parse(cli.stdout).milestoneIssues, [])
      assert.equal(readFileSync(outFile, 'utf8'), `${manual}\n`)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('keeps timeline-verified milestone issues whose closing PR still merges at the current head (P1-2)', async () => {
    const { dir, git, baseSha } = makeTempGitRepo()
    try {
      writeFileSync(join(dir, 'pr.txt'), 'pr\n')
      git(['add', '.'])
      git(['commit', '-m', 'feat: squash without PR suffix'])
      const headSha = git(['rev-parse', 'HEAD'])
      git(['update-ref', 'refs/remotes/origin/dev', headSha])
      const prFixtures = {
        4300: makeGraphqlPr({ number: 4300, mergeCommitSha: headSha, title: 'feat: squash', body: 'Fixes #490' }),
      }
      const fetchImpl = async (url, init = {}) => {
        if (String(url).endsWith('/graphql')) return handleGraphqlPrQuery(init.body, prFixtures)
        if (String(url).includes('/issues/490/timeline')) {
          return new Response(JSON.stringify([
            { event: 'cross-referenced', source: { issue: { number: 4300, state: 'closed', pull_request: {}, repository: { full_name: 'Fei-Craft/DS-Bot' } } } },
          ]), { status: 200 })
        }
        return new Response('[]', { status: 200 })
      }
      const collected = await collectClosingIssuesForRelease({ baseRef: baseSha, headRef: headSha, cwd: dir, token: 'fake-token', fetchImpl })
      assert.deepEqual(collected.issues, [])
      const verified = await verifyCandidateIssuesInRange({
        issueNumbers: [490, 491],
        collected,
        baseRef: baseSha,
        headRef: headSha,
        repo: 'Fei-Craft/DS-Bot',
        token: 'fake-token',
        cwd: dir,
        fetchImpl,
      })
      assert.deepEqual([...verified], [490])
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('closes only still-open non-PR issues on fast-forward main push and refuses non-ancestor baseRef (force-push)', async () => {
    const { dir, git, baseSha } = makeTempGitRepo()
    try {
      // Create a diverged commit to test force-push guard
      git(['checkout', '-b', 'diverged', baseSha])
      writeFileSync(join(dir, 'div.txt'), 'div\n')
      git(['add', '.'])
      git(['commit', '-m', 'diverged'])
      const divergedSha = git(['rev-parse', 'HEAD'])

      git(['checkout', 'main'])
      writeFileSync(join(dir, 'fix.txt'), 'ok\n')
      git(['add', '.'])
      git(['commit', '-m', 'Merge pull request #4100 from Fei-Craft/fix/x\n\nfix: x\n\nFixes #504'])
      const headSha = git(['rev-parse', 'HEAD'])

      // Non-ancestor baseRef (force-push) must fail closed without calling fetch
      const forcedRes = await closeMissedIssuesOnMain({
        baseRef: divergedSha,
        headRef: headSha,
        repo: 'Fei-Craft/DS-Bot',
        token: 'fake-token',
        cwd: dir,
        fetchImpl: async () => { throw new Error('must not call API on non-ancestor push') },
      })
      assert.deepEqual(forcedRes.closed, [])
      assert.deepEqual(forcedRes.skipped, [{ reason: 'non-ancestor-base-ref' }])

      const calls = []
      const prFixtures = {
        4100: makeGraphqlPr({
          number: 4100,
          mergedAt: '2026-12-18T00:00:00Z',
          mergeCommitSha: headSha,
          title: 'fix: x',
          body: 'Fixes #501\nFixes #502\nFixes #503',
        }),
      }
      const fetchImpl = async (url, init = {}) => {
        const method = init.method || 'GET'
        calls.push({ method, url, body: init.body ? JSON.parse(init.body) : null })
        if (url.endsWith('/graphql')) {
          return handleGraphqlPrQuery(init.body, prFixtures)
        }
        if (method === 'GET' && url.endsWith('/issues/501')) return jsonResponse({ number: 501, state: 'open' })
        if (method === 'GET' && url.endsWith('/issues/502')) return jsonResponse({ number: 502, state: 'closed' })
        if (method === 'GET' && url.endsWith('/issues/503')) return jsonResponse({ number: 503, state: 'open', pull_request: { url: 'x' } })
        if (method === 'GET' && url.endsWith('/issues/504')) return jsonResponse({ number: 504, state: 'open' })
        return jsonResponse({ ok: true })
      }

      const res = await closeMissedIssuesOnMain({
        baseRef: baseSha,
        headRef: headSha,
        repo: 'Fei-Craft/DS-Bot',
        token: 'fake-token',
        cwd: dir,
        fetchImpl,
      })

      assert.deepEqual(res.closed.map((c) => c.issue), [501, 504])
      assert.deepEqual(res.alreadyClosed, [502])
      assert.deepEqual(res.skipped, [{ issue: 503, reason: 'is-pull-request' }])
      const patchCall = calls.find((c) => c.method === 'PATCH' && c.url.endsWith('/issues/501'))
      assert.deepEqual(patchCall?.body, { state: 'closed', state_reason: 'completed' })
      // Commit-only issue #504 must NOT duplicate the SHA in its closing comment
      const comment504 = calls.find((c) => c.method === 'POST' && c.url.endsWith('/issues/504/comments'))?.body?.body || ''
      const shortSha = headSha.slice(0, 7)
      assert.equal(comment504.split(shortSha).length - 1, 1, 'commit-only closing comment must mention SHA once')
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('prevents double-toggle on short SHA + Revert Merge PR, supports GitHub UI Reverts repo#N on squash PRs, honors re-revert, and skips 410 Gone', async () => {
    const { dir, git, baseSha } = makeTempGitRepo()
    try {
      // 1. Merge PR #3629 reverted with an 8-char short SHA AND `Revert "Merge pull request #3629"` subject
      git(['checkout', '-b', 'feat/short-sha-revert'])
      writeFileSync(join(dir, 's1.txt'), '1\n')
      git(['add', '.'])
      git(['commit', '-m', 'feat: s1\n\nFixes #701'])
      git(['checkout', 'main'])
      git(['merge', '--no-ff', 'feat/short-sha-revert', '-m', 'Merge pull request #3629 from Fei-Craft/feat/s1\n\nfeat: s1'])
      const merge3629 = git(['rev-parse', 'HEAD'])
      const short3629 = merge3629.slice(0, 8)
      git(['revert', '-m', '1', '--no-commit', merge3629])
      git(['commit', '-m', `Revert "Merge pull request #3629 from Fei-Craft/feat/s1"\n\nReverts commit ${short3629}.`])

      // 2. Squash PR #4010 reverted via GitHub UI `Reverts Fei-Craft/DS-Bot#4010`
      writeFileSync(join(dir, 's2.txt'), '2\n')
      git(['add', '.'])
      git(['commit', '-m', 'feat: s2 (#4010)\n\nFixes #702'])
      const sha4010 = git(['rev-parse', 'HEAD'])
      git(['revert', '--no-commit', sha4010])
      git(['commit', '-m', 'Revert "feat: s2"\n\nReverts Fei-Craft/DS-Bot#4010'])

      // 3. Re-reverted fix (#703) becomes active again, plus a deleted/410 issue (#704)
      writeFileSync(join(dir, 's3.txt'), '3\n')
      git(['add', '.'])
      git(['commit', '-m', 'fix: s3\n\nFixes #703\nFixes #704'])
      const shaS3 = git(['rev-parse', 'HEAD'])
      git(['revert', '--no-edit', shaS3])
      const revertS3 = git(['rev-parse', 'HEAD'])
      git(['revert', '--no-edit', revertS3])

      const headSha = git(['rev-parse', 'HEAD'])

      const res = await closeMissedIssuesOnMain({
        baseRef: baseSha,
        headRef: headSha,
        repo: 'Fei-Craft/DS-Bot',
        token: 'fake',
        cwd: dir,
        fetchImpl: async (url, init = {}) => {
          if ((init.method || 'GET') === 'GET' && url.endsWith('/issues/703')) {
            return jsonResponse({ number: 703, state: 'open' })
          }
          if ((init.method || 'GET') === 'GET' && url.endsWith('/issues/704')) {
            return { ok: false, status: 410, text: async () => '<html>Gone</html>' }
          }
          return jsonResponse({ ok: true })
        },
      })

      assert.deepEqual(res.issues, [703, 704], 'reverted #701/#702 must stay excluded while re-reverted #703 is active')
      assert.deepEqual(res.closed.map((c) => c.issue), [703])
      assert.deepEqual(res.skipped, [{ issue: 704, reason: 'gone' }])
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('keeps squash feature PRs with internal WIP reverts and Reapply PRs, prevents cross-commit merge revert double-toggle, cascades re-revert of merge revert PR, and never retries POST', async () => {
    const { dir, git, baseSha } = makeTempGitRepo()
    try {
      // 1. Squash feature PR #4100 whose body includes a branch-internal `* Revert "wip"` bullet
      writeFileSync(join(dir, 'wip.txt'), 'ok\n')
      git(['add', '.'])
      git(['commit', '-m', 'feat: fix leak (#4100)\n\n* feat: try 1\n* Revert "wip: bad attempt"\n\nThis reverts commit deadbeef1234.'])
      const sha4100 = git(['rev-parse', 'HEAD'])

      // 2. Reapply PR #4200 must NOT be skipped as a revert PR
      writeFileSync(join(dir, 'reapply.txt'), 'ok\n')
      git(['add', '.'])
      git(['commit', '-m', 'Merge pull request #4200 from Fei-Craft/reapply/x\n\nReapply "feat: schedule push"'])
      const sha4200 = git(['rev-parse', 'HEAD'])

      // 3. Cross-commit double-toggle: side branch commit R1 reverts M1, AND merge commit M2 repeats `Reverts #4300` -> M1 must STAY reverted!
      git(['checkout', '-b', 'feat/4300'])
      writeFileSync(join(dir, 'm1.txt'), 'm1\n')
      git(['add', '.'])
      git(['commit', '-m', 'feat: m1\n\nFixes #803'])
      git(['checkout', 'main'])
      git(['merge', '--no-ff', 'feat/4300', '-m', 'Merge pull request #4300 from Fei-Craft/feat/4300\n\nfeat: m1'])
      const merge4300 = git(['rev-parse', 'HEAD'])

      git(['checkout', '-b', 'revert/4300'])
      git(['revert', '-m', '1', '--no-commit', merge4300])
      git(['commit', '-m', `Revert "Merge pull request #4300"\n\nThis reverts commit ${merge4300}.`])
      git(['checkout', 'main'])
      git(['merge', '--no-ff', 'revert/4300', '-m', 'Merge pull request #4301 from Fei-Craft/revert/4300\n\nRevert "Merge pull request #4300"\n\nReverts Fei-Craft/DS-Bot#4300'])

      // 4. Re-revert a merge revert PR (#4401 reverting #4400) via #4402 -> #4400 becomes active again!
      git(['checkout', '-b', 'feat/4400'])
      writeFileSync(join(dir, 'm2.txt'), 'm2\n')
      git(['add', '.'])
      git(['commit', '-m', 'feat: m2\n\nFixes #804'])
      git(['checkout', 'main'])
      git(['merge', '--no-ff', 'feat/4400', '-m', 'Merge pull request #4400 from Fei-Craft/feat/4400\n\nfeat: m2'])
      const merge4400 = git(['rev-parse', 'HEAD'])

      git(['checkout', '-b', 'revert/4400'])
      git(['revert', '-m', '1', '--no-commit', merge4400])
      git(['commit', '-m', `Revert "Merge pull request #4400"\n\nThis reverts commit ${merge4400}.`])
      git(['checkout', 'main'])
      git(['merge', '--no-ff', 'revert/4400', '-m', 'Merge pull request #4401 from Fei-Craft/revert/4400\n\nRevert "Merge pull request #4400"'])
      const merge4401 = git(['rev-parse', 'HEAD'])

      git(['revert', '-m', '1', '--no-commit', merge4401])
      git(['commit', '-m', 'Revert "Merge pull request #4401"\n\nReverts Fei-Craft/DS-Bot#4401'])

      const headSha = git(['rev-parse', 'HEAD'])

      let graphqlAttempts = 0
      let postAttempts = 0
      const prMap = {
        4100: makeGraphqlPr({ number: 4100, mergedAt: '2026-12-18T00:00:00Z', mergeCommitSha: sha4100, title: 'feat: fix leak', body: 'Fixes #801' }),
        4200: makeGraphqlPr({ number: 4200, mergedAt: '2026-12-18T00:00:00Z', mergeCommitSha: sha4200, title: 'Reapply "feat: schedule push"', body: 'Fixes #802' }),
        4400: makeGraphqlPr({ number: 4400, mergedAt: '2026-12-18T00:00:00Z', mergeCommitSha: merge4400, title: 'feat: m2', body: 'Fixes #804' }),
      }

      const collected = await collectClosingIssuesForRelease({
        baseRef: baseSha,
        headRef: headSha,
        repo: 'Fei-Craft/DS-Bot',
        token: 'fake',
        cwd: dir,
        fetchImpl: async (url, init = {}) => {
          assert.ok(url.endsWith('/graphql'))
          graphqlAttempts += 1
          if (graphqlAttempts === 1) return { ok: false, status: 502, text: async () => '<html>Bad Gateway</html>' }
          return handleGraphqlPrQuery(init.body, prMap)
        },
      })
      assert.equal(graphqlAttempts, 2, 'read-only GraphQL 502 must retry once')
      assert.deepEqual(collected.issues, [801, 802, 804])

      // Verify POST comment never retries on 502 (the close already succeeded, so the failed
      // comment is reported on the closed entry instead of aborting the remaining closures).
      const commentFailed = await closeMissedIssuesOnMain({
        baseRef: baseSha,
        headRef: headSha,
        repo: 'Fei-Craft/DS-Bot',
        token: 'fake',
        cwd: dir,
        fetchImpl: async (url, init = {}) => {
          const method = init.method || 'GET'
          if (url.endsWith('/graphql')) return handleGraphqlPrQuery(init.body, prMap)
          if (method === 'GET' && /\/issues\/\d+$/u.test(url)) return jsonResponse({ number: 801, state: 'open' })
          if (method === 'POST') {
            postAttempts += 1
            return { ok: false, status: 502, text: async () => '<html>Bad Gateway</html>' }
          }
          return jsonResponse({ ok: true })
        },
      })
      assert.ok(commentFailed.closed.length > 0)
      assert.equal(postAttempts, commentFailed.closed.length, 'non-idempotent POST comment must never retry on 5xx')
      for (const entry of commentFailed.closed) assert.match(entry.commentError, /502/u)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('freezes merged PR title and body at mergedAt so unreviewed post-merge edits can never authorize issue closures (and fails closed on unverifiable history or malformed 200 JSON)', async () => {
    // 1. Pure resolvePrTextAtMerge unit checks
    const preMergeEdited = resolvePrTextAtMerge({
      mergedAt: '2026-12-18T10:00:00Z',
      lastEditedAt: '2026-12-18T09:30:00Z',
      title: 'fix: safe',
      body: 'Fixes #100',
      timelineItems: { pageInfo: { hasNextPage: false }, nodes: [] },
    })
    assert.equal(preMergeEdited.titleOk, true)
    assert.equal(preMergeEdited.bodyOk, true)
    assert.equal(preMergeEdited.body, 'Fixes #100')

    // Post-merge body edit injecting `Fixes #999` + post-merge title rename injecting `Fixes #998`
    const postMergeTampered = resolvePrTextAtMerge({
      mergedAt: '2026-12-18T10:00:00Z',
      lastEditedAt: '2026-12-18T12:00:00Z',
      title: 'fix: safe (Fixes #998)',
      body: 'Fixes #100\nFixes #999',
      timelineItems: {
        pageInfo: { hasNextPage: false },
        nodes: [
          { createdAt: '2026-12-18T09:00:00Z', previousTitle: 'wip', currentTitle: 'fix: safe' },
          { createdAt: '2026-12-18T11:00:00Z', previousTitle: 'fix: safe', currentTitle: 'fix: safe (Fixes #997)' },
          { createdAt: '2026-12-18T12:00:00Z', previousTitle: 'fix: safe (Fixes #997)', currentTitle: 'fix: safe (Fixes #998)' },
        ],
      },
      userContentEdits: {
        pageInfo: { hasNextPage: false },
        nodes: [
          { editedAt: '2026-12-18T12:00:00Z', diff: 'Fixes #100\nFixes #999', deletedAt: null },
          { editedAt: '2026-12-18T09:30:00Z', diff: 'Fixes #100', deletedAt: null },
          { editedAt: '2026-12-18T09:00:00Z', diff: 'initial draft', deletedAt: null },
        ],
      },
    })
    assert.equal(postMergeTampered.titleOk, true)
    assert.equal(postMergeTampered.title, 'fix: safe')
    assert.equal(postMergeTampered.bodyOk, true)
    assert.equal(postMergeTampered.body, 'Fixes #100')

    // Deleted pre-merge revision fails closed
    const deletedPreMerge = resolvePrTextAtMerge({
      mergedAt: '2026-12-18T10:00:00Z',
      lastEditedAt: '2026-12-18T12:00:00Z',
      title: 'fix: safe',
      body: 'Fixes #999',
      timelineItems: { pageInfo: { hasNextPage: false }, nodes: [] },
      userContentEdits: {
        pageInfo: { hasNextPage: false },
        nodes: [
          { editedAt: '2026-12-18T12:00:00Z', diff: 'Fixes #999', deletedAt: null },
          { editedAt: '2026-12-18T09:00:00Z', diff: null, deletedAt: '2026-12-18T12:05:00Z' },
        ],
      },
    })
    assert.equal(deletedPreMerge.bodyOk, false)
    assert.equal(deletedPreMerge.bodyReason, 'pre-merge-body-deleted')

    // Truncated edit history without pre-merge revision fails closed
    const truncatedEdits = resolvePrTextAtMerge({
      mergedAt: '2026-12-18T10:00:00Z',
      lastEditedAt: '2026-12-18T12:00:00Z',
      title: 'fix: safe',
      body: 'Fixes #999',
      timelineItems: { pageInfo: { hasNextPage: false }, nodes: [] },
      userContentEdits: {
        pageInfo: { hasNextPage: true },
        nodes: [{ editedAt: '2026-12-18T12:00:00Z', diff: 'Fixes #999', deletedAt: null }],
      },
    })
    assert.equal(truncatedEdits.bodyOk, false)
    assert.equal(truncatedEdits.bodyReason, 'edit-history-truncated')

    // Truncated title rename history fails closed
    const truncatedTitle = resolvePrTextAtMerge({
      mergedAt: '2026-12-18T10:00:00Z',
      lastEditedAt: null,
      title: 'fix: safe (Fixes #998)',
      body: 'Fixes #100',
      timelineItems: { pageInfo: { hasNextPage: true }, nodes: [] },
    })
    assert.equal(truncatedTitle.titleOk, false)
    assert.equal(truncatedTitle.titleReason, 'title-history-truncated')

    // 2. End-to-end closeMissedIssuesOnMain: post-merge body/title edits, post-merge renamed revert PR,
    //    and multi-page userContentEdits pagination
    const { dir, git, baseSha } = makeTempGitRepo()
    try {
      writeFileSync(join(dir, 'p1.txt'), '1\n')
      git(['add', '.'])
      git(['commit', '-m', 'Merge pull request #5100 from Fei-Craft/fix/1101\n\nfix: real fix'])
      const sha5100 = git(['rev-parse', 'HEAD'])

      writeFileSync(join(dir, 'p2.txt'), '2\n')
      git(['add', '.'])
      git(['commit', '-m', 'Merge pull request #5101 from Fei-Craft/revert/old\n\nRevert old change'])
      const sha5101 = git(['rev-parse', 'HEAD'])

      writeFileSync(join(dir, 'p3.txt'), '3\n')
      git(['add', '.'])
      git(['commit', '-m', 'Merge pull request #5102 from Fei-Craft/fix/deleted\n\nfix: deleted history'])
      const sha5102 = git(['rev-parse', 'HEAD'])

      const headSha = git(['rev-parse', 'HEAD'])

      const prMap = {
        5100: makeGraphqlPr({
          number: 5100,
          mergedAt: '2026-12-18T10:00:00Z',
          mergeCommitSha: sha5100,
          title: 'fix: real fix (Fixes #9992)',
          body: 'Fixes #1101\nFixes #9991',
          lastEditedAt: '2026-12-18T14:00:00Z',
          timelineNodes: [
            { createdAt: '2026-12-18T13:00:00Z', previousTitle: 'fix: real fix', currentTitle: 'fix: real fix (Fixes #9992)' },
          ],
          editPages: [
            {
              pageInfo: { hasNextPage: true, endCursor: 'e-cursor-1' },
              nodes: [{ editedAt: '2026-12-18T14:00:00Z', diff: 'Fixes #1101\nFixes #9991', deletedAt: null }],
            },
            {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [{ editedAt: '2026-12-18T09:00:00Z', diff: 'Fixes #1101', deletedAt: null }],
            },
          ],
        }),
        5101: makeGraphqlPr({
          number: 5101,
          mergedAt: '2026-12-18T10:05:00Z',
          mergeCommitSha: sha5101,
          title: 'feat: renamed (Fixes #9993)',
          body: 'Fixes #9994',
          lastEditedAt: null,
          timelineNodes: [
            { createdAt: '2026-12-18T15:00:00Z', previousTitle: 'Revert "feat: old"', currentTitle: 'feat: renamed (Fixes #9993)' },
          ],
        }),
        5102: makeGraphqlPr({
          number: 5102,
          mergedAt: '2026-12-18T10:10:00Z',
          mergeCommitSha: sha5102,
          title: 'fix: deleted history',
          body: 'Fixes #9995',
          lastEditedAt: '2026-12-18T16:00:00Z',
          editPages: [
            {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                { editedAt: '2026-12-18T16:00:00Z', diff: 'Fixes #9995', deletedAt: null },
                { editedAt: '2026-12-18T09:50:00Z', diff: null, deletedAt: '2026-12-18T16:01:00Z' },
              ],
            },
          ],
        }),
      }

      const closedTargets = []
      const res = await closeMissedIssuesOnMain({
        baseRef: baseSha,
        headRef: headSha,
        repo: 'Fei-Craft/DS-Bot',
        token: 'fake',
        cwd: dir,
        fetchImpl: async (url, init = {}) => {
          const method = init.method || 'GET'
          if (url.endsWith('/graphql')) return handleGraphqlPrQuery(init.body, prMap)
          if (method === 'GET' && /\/issues\/(\d+)$/u.test(url)) {
            const num = Number(/\/issues\/(\d+)$/u.exec(url)[1])
            return jsonResponse({ number: num, state: 'open' })
          }
          if (method === 'PATCH' && /\/issues\/(\d+)$/u.test(url)) {
            closedTargets.push(Number(/\/issues\/(\d+)$/u.exec(url)[1]))
          }
          return jsonResponse({ ok: true })
        },
      })

      assert.deepEqual(res.issues, [1101], 'only pre-merge approved #1101 may be collected; all post-merge injections must be ignored')
      assert.deepEqual(closedTargets, [1101])
      assert.ok(res.skippedPrs.some((s) => s.pr === 5101 && s.reason === 'revert-pr'))
      assert.ok(res.skippedPrs.some((s) => s.pr === 5102 && s.reason === 'pre-merge-body-deleted'))

      // Malformed HTTP 200 HTML response must throw instead of silently returning null
      await assert.rejects(
        () => collectClosingIssuesForRelease({
          baseRef: baseSha,
          headRef: headSha,
          repo: 'Fei-Craft/DS-Bot',
          token: 'fake',
          cwd: dir,
          fetchImpl: async () => ({ ok: true, status: 200, text: async () => '<html>Maintenance</html>' }),
        }),
        /Invalid JSON from GitHub API/u,
      )
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('restores original fixes across Squash Revert PR + Reverts repo#N and Squash Reapply PR, and collapses CRLF blank lines', async () => {
    const crlfBody = 'Header\r\n\r\n<!-- auto-fixes -->\r\nFixes #1\r\n<!-- /auto-fixes -->\r\n\r\nFooter\r\n'
    // The seam collapses to one blank line while the user's own CRLF line endings stay intact.
    assert.equal(reconcileAutoFixesBlock(crlfBody, []), 'Header\r\n\r\nFooter\r\n')
    assert.equal(reconcileAutoFixesBlock('Header\r\n\r\n<!-- auto-fixes -->\r\nFixes #1\r\n<!-- /auto-fixes -->\r\n', []), 'Header\n')

    const { dir, git, baseSha } = makeTempGitRepo()
    try {
      // Scenario 1: Squash PR #10 -> Squash Revert PR #11 -> Reverts repo#11 restores #1001
      writeFileSync(join(dir, 'a.txt'), 'a\n')
      git(['add', '.'])
      git(['commit', '-m', 'feat: a (#10)\n\nFixes #1001'])
      const sha10 = git(['rev-parse', 'HEAD'])
      git(['revert', '--no-commit', sha10])
      git(['commit', '-m', 'Revert "feat: a" (#11)\n\nReverts Fei-Craft/DS-Bot#10'])
      const sha11 = git(['rev-parse', 'HEAD'])
      git(['revert', '--no-commit', sha11])
      git(['commit', '-m', 'Reapply "feat: a" (#12)\n\nReverts Fei-Craft/DS-Bot#11'])

      // Scenario 2: Squash PR #20 -> Revert #21 -> Squash Reapply PR #22 (`This reverts commit <sha21>`) restores #2002
      writeFileSync(join(dir, 'b.txt'), 'b\n')
      git(['add', '.'])
      git(['commit', '-m', 'feat: b (#20)\n\nFixes #2002'])
      const sha20 = git(['rev-parse', 'HEAD'])
      git(['revert', '--no-commit', sha20])
      git(['commit', '-m', `Revert "feat: b"\n\nThis reverts commit ${sha20}.`])
      const sha21 = git(['rev-parse', 'HEAD'])
      git(['revert', '--no-commit', sha21])
      git(['commit', '-m', `Reapply "feat: b" (#22)\n\nThis reverts commit ${sha21}.`])

      const headSha = git(['rev-parse', 'HEAD'])
      const collected = await collectClosingIssuesForRelease({
        baseRef: baseSha,
        headRef: headSha,
        repo: 'Fei-Craft/DS-Bot',
        token: '',
        cwd: dir,
      })
      assert.deepEqual(collected.issues, [1001, 2002])
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('handles same-second PR title/body edits fail-closed unless timeline order explicitly proves pre-merge before MERGED_EVENT (P1-1)', async () => {
    const ts = '2026-12-18T10:00:00Z'

    // 1. Same-second title rename proven BEFORE MergedEvent -> adopted
    const renameBeforeMerge = resolvePrTextAtMerge({
      mergedAt: ts,
      lastEditedAt: null,
      title: 'fix: approved title (Fixes #201)',
      body: 'Body ok',
      timelineItems: {
        pageInfo: { hasNextPage: false },
        nodes: [
          { __typename: 'RenamedTitleEvent', createdAt: ts, previousTitle: 'wip', currentTitle: 'fix: approved title (Fixes #201)' },
          { __typename: 'MergedEvent', createdAt: ts },
        ],
      },
    })
    assert.equal(renameBeforeMerge.titleOk, true)
    assert.equal(renameBeforeMerge.title, 'fix: approved title (Fixes #201)')
    assert.equal(renameBeforeMerge.bodyOk, true)

    // 2. Same-second title rename proven AFTER MergedEvent -> reverts to previousTitle (blocks #999 injection)
    const renameAfterMerge = resolvePrTextAtMerge({
      mergedAt: ts,
      lastEditedAt: null,
      title: 'fix: approved title (Fixes #999)',
      body: 'Body ok',
      timelineItems: {
        pageInfo: { hasNextPage: false },
        nodes: [
          { __typename: 'MergedEvent', createdAt: ts },
          { __typename: 'RenamedTitleEvent', createdAt: ts, previousTitle: 'fix: approved title (Fixes #202)', currentTitle: 'fix: approved title (Fixes #999)' },
        ],
      },
    })
    assert.equal(renameAfterMerge.titleOk, true)
    assert.equal(renameAfterMerge.title, 'fix: approved title (Fixes #202)')

    // 3. Same-second title rename WITHOUT MergedEvent -> cannot prove order -> fail-closed
    const renameAmbiguous = resolvePrTextAtMerge({
      mergedAt: ts,
      lastEditedAt: null,
      title: 'fix: ambiguous (Fixes #998)',
      body: 'Body ok',
      timelineItems: {
        pageInfo: { hasNextPage: false },
        nodes: [
          { __typename: 'RenamedTitleEvent', createdAt: ts, previousTitle: 'wip', currentTitle: 'fix: ambiguous (Fixes #998)' },
        ],
      },
    })
    assert.equal(renameAmbiguous.titleOk, false)
    assert.equal(renameAmbiguous.titleReason, 'same-second-title-rename-ambiguous')
    assert.equal(renameAmbiguous.title, '')

    // 4. Same-second body edit (lastEditedAt === mergedAt) -> no timeline ordering for body edits -> fail-closed
    const sameSecBody = resolvePrTextAtMerge({
      mergedAt: ts,
      lastEditedAt: ts,
      title: 'fix: safe',
      body: 'Fixes #997',
      timelineItems: {
        pageInfo: { hasNextPage: false },
        nodes: [{ __typename: 'MergedEvent', createdAt: ts }],
      },
    })
    assert.equal(sameSecBody.titleOk, true)
    assert.equal(sameSecBody.bodyOk, false)
    assert.equal(sameSecBody.bodyReason, 'same-second-body-edit-ambiguous')
    assert.equal(sameSecBody.body, '')

    // 5. Post-merge edit with an intermediate same-second edit node must ALSO fail closed (never fall back to older revision)
    const sameSecEditNode = resolvePrTextAtMerge({
      mergedAt: ts,
      lastEditedAt: '2026-12-18T12:00:00Z',
      title: 'fix: safe',
      body: 'Fixes #996',
      timelineItems: {
        pageInfo: { hasNextPage: false },
        nodes: [{ __typename: 'MergedEvent', createdAt: ts }],
      },
      userContentEdits: {
        pageInfo: { hasNextPage: false },
        nodes: [
          { editedAt: '2026-12-18T12:00:00Z', diff: 'Fixes #996', deletedAt: null },
          { editedAt: ts, diff: 'removed Fixes #203 right before or after merge', deletedAt: null },
          { editedAt: '2026-12-18T09:00:00Z', diff: 'Fixes #203', deletedAt: null },
        ],
      },
    })
    assert.equal(sameSecEditNode.bodyOk, false)
    assert.equal(sameSecEditNode.bodyReason, 'same-second-body-edit-ambiguous')

    // 6. End-to-end: multi-page timeline proves same-second rename was pre-merge, while same-second
    //    body edit and unprovable same-second rename fail closed without closing injected issues.
    const { dir, git, baseSha } = makeTempGitRepo()
    try {
      writeFileSync(join(dir, 'a.txt'), 'a\n')
      git(['add', '.'])
      git(['commit', '-m', 'Merge pull request #6100 from Fei-Craft/fix/a\n\nfix: a'])
      const sha6100 = git(['rev-parse', 'HEAD'])

      writeFileSync(join(dir, 'b.txt'), 'b\n')
      git(['add', '.'])
      git(['commit', '-m', 'Merge pull request #6101 from Fei-Craft/fix/b\n\nfix: b'])
      const sha6101 = git(['rev-parse', 'HEAD'])

      writeFileSync(join(dir, 'c.txt'), 'c\n')
      git(['add', '.'])
      git(['commit', '-m', 'Merge pull request #6102 from Fei-Craft/fix/c\n\nfix: c'])
      const sha6102 = git(['rev-parse', 'HEAD'])

      const headSha = git(['rev-parse', 'HEAD'])
      const prMap = {
        6100: makeGraphqlPr({
          number: 6100,
          mergedAt: ts,
          mergeCommitSha: sha6100,
          title: 'fix: paginated pre-merge (Fixes #601)',
          body: 'Safe body',
          timelinePages: [
            {
              pageInfo: { hasNextPage: true, endCursor: 't-cursor-1' },
              nodes: [{ __typename: 'RenamedTitleEvent', createdAt: ts, previousTitle: 'wip', currentTitle: 'fix: paginated pre-merge (Fixes #601)' }],
            },
            {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [{ __typename: 'MergedEvent', createdAt: ts }],
            },
          ],
        }),
        6101: makeGraphqlPr({
          number: 6101,
          mergedAt: ts,
          mergeCommitSha: sha6101,
          title: 'fix: same-second body edit',
          body: 'Fixes #602',
          lastEditedAt: ts,
          timelineNodes: [{ __typename: 'MergedEvent', createdAt: ts }],
        }),
        6102: makeGraphqlPr({
          number: 6102,
          mergedAt: ts,
          mergeCommitSha: sha6102,
          title: 'fix: same-second post-merge rename (Fixes #603)',
          body: 'Fixes #604',
          timelineNodes: [
            { __typename: 'MergedEvent', createdAt: ts },
            { __typename: 'RenamedTitleEvent', createdAt: ts, previousTitle: 'fix: original title', currentTitle: 'fix: same-second post-merge rename (Fixes #603)' },
          ],
        }),
      }

      const collected = await collectClosingIssuesForRelease({
        baseRef: baseSha,
        headRef: headSha,
        repo: 'Fei-Craft/DS-Bot',
        token: 'fake',
        cwd: dir,
        fetchImpl: async (url, init = {}) => handleGraphqlPrQuery(init.body, prMap),
      })
      assert.deepEqual(collected.issues, [601, 604])
      assert.ok(collected.skippedPrs.some((s) => s.pr === 6101 && s.reason === 'same-second-body-edit-ambiguous'))
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('strips 4-space/tab indented code blocks, unclosed fences, 4-backtick/tilde long fences containing inner fences, and multi-backtick inline code (P2-1)', () => {
    const text = [
      'Fixes #701',
      '',
      'Indented example:',
      '',
      '    Fixes #7101',
      '\tCloses #7102',
      '',
      'Long backtick fence containing triple backticks:',
      '````markdown',
      '```',
      'Fixes #7103',
      '```',
      'Resolves #7104',
      '````',
      '',
      'Long tilde fence containing triple tildes and triple backticks:',
      '~~~~md',
      '```',
      'Fixes #7105',
      '```',
      '~~~',
      'Closes #7106',
      '~~~~',
      '',
      'Multi-backtick inline code: ``Fixes #7107`` and `` `Closes #7108` `` and ```Resolves #7109```.',
      'Closes #702',
      '',
      'Unclosed fence at EOF:',
      '```md',
      'Fixes #7110',
      'Closes #7111',
    ].join('\n')

    assert.deepEqual(
      [...extractEffectiveClosingIssueNumbers(text, 'Fei-Craft/DS-Bot')].sort((a, b) => a - b),
      [701, 702],
    )

    // Unclosed tilde fence at EOF also fails closed
    const unclosedTilde = 'Fixes #703\n~~~txt\nFixes #7112\n'
    assert.deepEqual([...extractEffectiveClosingIssueNumbers(unclosedTilde, 'Fei-Craft/DS-Bot')], [703])
  })

  it('strips fenced and indented code blocks inside list items and blockquotes before closing on main (P1-1)', async () => {
    const listFence = '- ```text\n  Fixes #481\n  ```'
    const ids = (text) => [...extractEffectiveClosingIssueNumbers(text, 'Fei-Craft/DS-Bot')].sort((a, b) => a - b)
    assert.deepEqual(ids(listFence), [])
    assert.deepEqual(ids(`Fixes #480\n\n${listFence}\n- Fixes #482`), [480, 482])
    // Ordered / nested / `*` `+` markers, tilde fences, unclosed fences ending with their list item,
    // list-item indented code, and fences inside blockquoted list items.
    assert.deepEqual(ids('1. ```\n   Fixes #4811\n   ```\n2. Closes #4812'), [4812])
    assert.deepEqual(ids('- outer\n  * ~~~\n    Fixes #4813\n    ~~~\n  + Resolves #4814'), [4814])
    assert.deepEqual(ids('- ```md\n  Fixes #4815\n\n  Fixes #4816\nCloses #4817'), [4817])
    assert.deepEqual(ids('- item\n\n      Fixes #4818\n\n  Closes #4819'), [4819])
    assert.deepEqual(ids('-     Fixes #4820\n- Fixes #4821'), [4821])
    assert.deepEqual(ids('> - ```\n>   Fixes #4822\n>   ```'), [])
    assert.deepEqual(ids('- lazy paragraph\ncontinues Fixes #4823'), [4823])
    // A fence implicitly closes when its list item ends (CommonMark), so later prose still counts.
    assert.deepEqual(ids('- ```\n  Fixes #4824\nFixes #4825'), [4825])

    const { dir, git, baseSha } = makeTempGitRepo()
    try {
      writeFileSync(join(dir, 'list.txt'), 'list\n')
      git(['add', '.'])
      git(['commit', '-m', `docs: list code sample\n\n${listFence}`])
      writeFileSync(join(dir, 'fix.txt'), 'fix\n')
      git(['add', '.'])
      git(['commit', '-m', 'Merge pull request #4190 from Fei-Craft/fix/list\n\nfix: list'])
      const headSha = git(['rev-parse', 'HEAD'])

      const prFixtures = {
        4190: makeGraphqlPr({
          number: 4190,
          mergeCommitSha: headSha,
          title: 'fix: list',
          body: `Fixes #480\n\n${listFence}\n`,
        }),
      }
      const patched = []
      const fetchImpl = async (url, init = {}) => {
        const method = init.method || 'GET'
        if (url.endsWith('/graphql')) return handleGraphqlPrQuery(init.body, prFixtures)
        if (method === 'PATCH') patched.push(url)
        const m = /\/issues\/(\d+)$/u.exec(url)
        if (method === 'GET' && m) return jsonResponse({ number: Number(m[1]), state: 'open' })
        return jsonResponse({ ok: true })
      }

      const res = await closeMissedIssuesOnMain({
        baseRef: baseSha,
        headRef: headSha,
        repo: 'Fei-Craft/DS-Bot',
        token: 'fake-token',
        cwd: dir,
        fetchImpl,
      })
      assert.deepEqual(res.issues, [480])
      assert.deepEqual(res.closed.map((c) => c.issue), [480])
      assert.ok(!patched.some((u) => u.endsWith('/issues/481')), 'list-item code block must never close #481')
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('parses merged PR title and body as independent documents and strips lazy blockquote continuation lines (P1-1)', async () => {
    const ids = (text) => [...extractEffectiveClosingIssueNumbers(text, 'Fei-Craft/DS-Bot')].sort((a, b) => a - b)
    const title = 'fix: release snapshot'
    const body = [
      '2. ```',
      '   Fixes #4901',
      '   ```',
      '3.     Closes #4902',
      '',
      '> Reporter wrote:',
      'Fixes #4903 on a lazy quote line',
      '',
      'Fixes #4900',
    ].join('\n')
    // Joining with a single newline lets the title paragraph swallow the leading `2.` list item,
    // so its fenced/indented code would leak closing keywords.
    assert.ok(ids(`${title}\n${body}`).includes(4901))
    assert.deepEqual([...extractPrClosingIssueNumbers({ title, body }, 'Fei-Craft/DS-Bot')], [4900])
    assert.deepEqual([...extractPrClosingIssueNumbers({ title: 'fix: crash (Fixes #4905)', body: '' }, 'Fei-Craft/DS-Bot')], [4905])

    // Lazy continuation lines (no `>` marker) belong to the blockquote paragraph at any depth.
    assert.deepEqual(ids('> quoted\nlazy Fixes #4906\n\nFixes #4907'), [4907])
    assert.deepEqual(ids('> > nested\nlazy Closes #4908'), [])
    assert.deepEqual(ids('- > quote in item\n  lazy Resolves #4909'), [])
    assert.deepEqual(ids('> quoted\n    indented lazy Fixes #4912'), [])
    // A blank line or a new block ends the quote; non-quote lazy continuation still counts.
    assert.deepEqual(ids('> quoted\n\nFixes #4910'), [4910])
    assert.deepEqual(ids('> quoted\n- Fixes #4911'), [4911])
    assert.deepEqual(ids('- lazy paragraph\ncontinues Fixes #4823'), [4823])

    const { dir, git, baseSha } = makeTempGitRepo()
    try {
      writeFileSync(join(dir, 'snapshot.txt'), 'snapshot\n')
      git(['add', '.'])
      git(['commit', '-m', 'Merge pull request #4950 from Fei-Craft/fix/snapshot\n\nfix: release snapshot'])
      const headSha = git(['rev-parse', 'HEAD'])
      const prFixtures = { 4950: makeGraphqlPr({ number: 4950, mergeCommitSha: headSha, title, body }) }
      const collected = await collectClosingIssuesForRelease({
        baseRef: baseSha,
        headRef: headSha,
        repo: 'Fei-Craft/DS-Bot',
        token: 'fake-token',
        cwd: dir,
        fetchImpl: async (url, init = {}) => handleGraphqlPrQuery(init.body, prFixtures),
      })
      assert.deepEqual(collected.scannedPrs, [4950])
      assert.deepEqual(collected.issues, [4900])
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('applies one paragraph soft-line-break boundary to negated and positive closing phrases (P1-2)', async () => {
    const ids = (text) => [...extractEffectiveClosingIssueNumbers(text, 'Fei-Craft/DS-Bot')].sort((a, b) => a - b)
    assert.deepEqual(ids('Does not\nfix #483'), [])
    assert.deepEqual(ids('Does not fix\n#483'), [])
    assert.deepEqual(ids('Does not fix:\n#483'), [])
    assert.deepEqual(ids('Does not\r\nfix #483'), [])
    assert.deepEqual(ids('This PR does\nnot fix #484 or\nclose #485.'), [])
    assert.deepEqual(ids('- Does not\n  fix #486'), [])
    assert.deepEqual(ids('暂不\nfix #487'), [])
    // Separate statements and paragraphs stay independent.
    assert.deepEqual(ids('Does not fix #488\nFixes #489'), [489])
    assert.deepEqual(ids('Does not\n\nfix #490'), [490])
    assert.deepEqual(ids('Does not\n```\nnote\n```\nfix #493'), [493])
    assert.deepEqual(ids('Fixes\n#491'), [491])
    assert.deepEqual(ids('Fixes\n\n#492'), [])

    const { dir, git, baseSha } = makeTempGitRepo()
    try {
      writeFileSync(join(dir, 'partial.txt'), 'partial\n')
      git(['add', '.'])
      git(['commit', '-m', 'fix: partial slice\n\nDoes not\nfix #483 yet, and does not fix\n#484.\n\nFixes #482'])
      const headSha = git(['rev-parse', 'HEAD'])
      const patched = []
      const fetchImpl = async (url, init = {}) => {
        const method = init.method || 'GET'
        if (method === 'PATCH') patched.push(url)
        const m = /\/issues\/(\d+)$/u.exec(url)
        if (method === 'GET' && m) return jsonResponse({ number: Number(m[1]), state: 'open' })
        return jsonResponse({ ok: true })
      }
      const res = await closeMissedIssuesOnMain({ baseRef: baseSha, headRef: headSha, repo: 'Fei-Craft/DS-Bot', token: 'fake-token', cwd: dir, fetchImpl })
      assert.deepEqual(res.issues, [482])
      assert.deepEqual(patched.map((u) => u.split('/').pop()), ['482'])
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('never treats generated <!-- auto-fixes --> / <!-- milestone-fixes --> blocks as standalone closing evidence on main (P1-3)', async () => {
    assert.equal(stripGeneratedFixesBlocks('a\n<!-- auto-fixes -->\nFixes #1\n<!-- /auto-fixes -->\nb'), 'a\n\nb')
    assert.equal(stripGeneratedFixesBlocks('Fixes #2\n<!-- milestone-fixes -->\nFixes #3\n'), 'Fixes #2\n')
    assert.equal(stripGeneratedFixesBlocks('Syncs `<!-- auto-fixes -->` safely. Fixes #4'), 'Syncs `<!-- auto-fixes -->` safely. Fixes #4')

    const { dir, git, baseSha } = makeTempGitRepo()
    try {
      writeFileSync(join(dir, 'real.txt'), 'real\n')
      git(['add', '.'])
      git(['commit', '-m', 'fix: real bug\n\nFixes #603'])
      writeFileSync(join(dir, 'squash.txt'), 'squash\n')
      git(['add', '.'])
      git(['commit', '-m', 'chore: squash with copied release body\n\n<!-- auto-fixes -->\nFixes #604\n<!-- /auto-fixes -->\n\n<!-- milestone-fixes -->\nFixes #605'])
      writeFileSync(join(dir, 'release.txt'), 'release\n')
      git(['add', '.'])
      git(['commit', '-m', 'Merge pull request #4500 from Fei-Craft/chore/release-0.4.14\n\nrelease: v0.4.14'])
      const headSha = git(['rev-parse', 'HEAD'])

      const prFixtures = {
        4500: makeGraphqlPr({
          number: 4500,
          baseRefName: 'main',
          mergeCommitSha: headSha,
          title: 'release: v0.4.14',
          body: '## Release v0.4.14\n\n<!-- milestone-fixes -->\nFixes #601\n<!-- /milestone-fixes -->\n\n<!-- auto-fixes -->\nFixes #602\nFixes #603\n<!-- /auto-fixes -->\n',
        }),
      }
      const patched = []
      const fetchImpl = async (url, init = {}) => {
        const method = init.method || 'GET'
        if (url.endsWith('/graphql')) return handleGraphqlPrQuery(init.body, prFixtures)
        if (method === 'PATCH') patched.push(url)
        const m = /\/issues\/(\d+)$/u.exec(url)
        if (method === 'GET' && m) return jsonResponse({ number: Number(m[1]), state: 'open' })
        return jsonResponse({ ok: true })
      }

      const collected = await collectClosingIssuesForRelease({ baseRef: baseSha, headRef: headSha, repo: 'Fei-Craft/DS-Bot', token: 'fake-token', cwd: dir, fetchImpl })
      assert.deepEqual(collected.scannedPrs, [4500])
      assert.deepEqual(collected.issues, [603])
      assert.deepEqual(collected.sourcesByIssue['603'], ['commit'])

      const res = await closeMissedIssuesOnMain({ baseRef: baseSha, headRef: headSha, repo: 'Fei-Craft/DS-Bot', token: 'fake-token', cwd: dir, fetchImpl })
      assert.deepEqual(res.closed.map((c) => c.issue), [603])
      assert.deepEqual(patched.map((u) => u.split('/').pop()), ['603'])
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('verifies or abandons <!-- milestone-fixes --> entries added after the reconcile snapshot instead of deleting them (P2-1)', async () => {
    const manual = '## Release v0.4.14'
    const snapshot = `${manual}\n\n<!-- milestone-fixes -->\nFixes #481\n<!-- /milestone-fixes -->\n`
    const latest = `${manual}\n\n<!-- milestone-fixes -->\nFixes #481\nFixes #482\nFixes #483\n<!-- /milestone-fixes -->\n`
    const noApi = async () => { throw new Error('no API call expected') }

    assert.deepEqual(
      await verifyMilestoneFixesAdditions({ body: snapshot, baselineBody: snapshot, fetchImpl: noApi }),
      { ok: true, added: [], verified: [] },
    )
    assert.deepEqual(
      await verifyMilestoneFixesAdditions({
        body: latest,
        baselineBody: snapshot,
        collected: { issues: [482, 483], scannedPrs: [], skippedPrs: [] },
        token: 'fake-token',
        fetchImpl: noApi,
      }),
      { ok: true, added: [482, 483], verified: [482, 483] },
    )
    // Additions checked through the timeline: #482 has no closing PR in range -> not verified, so the
    // stale snapshot must never delete it (abandon the overwrite instead).
    const partial = await verifyMilestoneFixesAdditions({
      body: latest,
      baselineBody: snapshot,
      collected: { issues: [483], scannedPrs: [], skippedPrs: [] },
      token: 'fake-token',
      fetchImpl: async () => new Response('[]', { status: 200 }),
    })
    assert.equal(partial.ok, false)
    assert.deepEqual(partial.added, [482, 483])
    assert.deepEqual(partial.verified, [483])
    assert.match(partial.reason, /milestone-fixes-added-unverified: #482/u)
    const missing = await verifyMilestoneFixesAdditions({ body: latest, baselineBody: snapshot, collected: null })
    assert.equal(missing.ok, false)
    assert.deepEqual(missing.added, [482, 483])
    const apiDown = await verifyMilestoneFixesAdditions({
      body: latest,
      baselineBody: snapshot,
      collected: { issues: [], scannedPrs: [], skippedPrs: [] },
      token: 'fake-token',
      fetchImpl: async () => { throw new Error('ECONNRESET') },
    })
    assert.equal(apiDown.ok, false)
    assert.match(apiDown.reason, /verification-failed/u)

    // CLI path used by release-auto-fixes.yml reconcile-pr.
    const dir = mkdtempSync(join(tmpdir(), 'dsb-milestone-race-'))
    try {
      const files = {
        inFile: join(dir, 'in.md'),
        outFile: join(dir, 'out.md'),
        snapshotFile: join(dir, 'snapshot.md'),
        collectFile: join(dir, 'collect.json'),
      }
      writeFileSync(files.inFile, latest)
      writeFileSync(files.snapshotFile, snapshot)
      writeFileSync(files.collectFile, JSON.stringify({ issues: [482, 483], scannedPrs: [], skippedPrs: [] }))
      const script = join(import.meta.dirname, '../../scripts/release-auto-fixes.mjs')
      const baseArgs = [
        script, '--mode', 'reconcile-body', '--body-file', files.inFile, '--out-file', files.outFile,
        '--issues', '', '--milestone-issues', '', '--milestone-baseline-file', files.snapshotFile,
        '--repo', 'Fei-Craft/DS-Bot', '--json',
      ]
      const verifiedRun = spawnSync(process.execPath, [...baseArgs, '--collect-file', files.collectFile], { cwd: dir, encoding: 'utf8' })
      assert.equal(verifiedRun.status, 0, verifiedRun.stderr)
      const verifiedSummary = JSON.parse(verifiedRun.stdout)
      assert.equal(verifiedSummary.changed, true)
      assert.deepEqual(verifiedSummary.milestoneIssues, [482, 483])
      assert.deepEqual(verifiedSummary.addedMilestoneIssues, [482, 483])
      // Stale #481 (unverified in the snapshot) is pruned; concurrent #482/#483 survive.
      assert.equal(readFileSync(files.outFile, 'utf8'), `${manual}\n\n<!-- milestone-fixes -->\nFixes #482\nFixes #483\n<!-- /milestone-fixes -->\n`)

      const abortedRun = spawnSync(process.execPath, baseArgs, { cwd: dir, encoding: 'utf8' })
      assert.equal(abortedRun.status, 0, abortedRun.stderr)
      const abortedSummary = JSON.parse(abortedRun.stdout)
      assert.equal(abortedSummary.changed, false)
      assert.equal(abortedSummary.aborted, true)
      assert.deepEqual(abortedSummary.addedMilestoneIssues, [482, 483])
      assert.match(abortedRun.stderr, /::warning::Skipping PR body rewrite/u)
      assert.equal(readFileSync(files.outFile, 'utf8'), latest)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('abandons the reconcile-pr rewrite when the release PR head moved after the scan (P1-1)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsb-head-race-'))
    try {
      const inFile = join(dir, 'in.md')
      const outFile = join(dir, 'out.md')
      const body = '## Release v0.4.14\n\n<!-- milestone-fixes -->\nFixes #481\nFixes #482\n<!-- /milestone-fixes -->\n'
      writeFileSync(inFile, body)
      const script = join(import.meta.dirname, '../../scripts/release-auto-fixes.mjs')
      const scanned = 'a'.repeat(40)
      const run = (extra) => spawnSync(process.execPath, [
        script, '--mode', 'reconcile-body', '--body-file', inFile, '--out-file', outFile,
        '--issues', '', '--milestone-issues', '481', '--repo', 'Fei-Craft/DS-Bot', '--json', ...extra,
      ], { cwd: dir, encoding: 'utf8' })

      // A newer push replaced the head: the stale scan (which would prune #482) never writes.
      const moved = run(['--expected-head-sha', scanned, '--current-head-sha', 'b'.repeat(40)])
      assert.equal(moved.status, 0, moved.stderr)
      const movedSummary = JSON.parse(moved.stdout)
      assert.equal(movedSummary.changed, false)
      assert.equal(movedSummary.aborted, true)
      assert.equal(movedSummary.reason, 'head-moved')
      assert.match(moved.stderr, /::warning::Skipping PR body rewrite: release PR head moved/u)
      assert.equal(readFileSync(outFile, 'utf8'), body)

      // Unknown latest head fails closed too.
      const unknown = run(['--expected-head-sha', scanned])
      assert.equal(JSON.parse(unknown.stdout).aborted, true)
      assert.equal(readFileSync(outFile, 'utf8'), body)

      // Same head (case-insensitive) proceeds with the verified rewrite.
      const same = run(['--expected-head-sha', scanned, '--current-head-sha', scanned.toUpperCase()])
      assert.equal(same.status, 0, same.stderr)
      assert.equal(JSON.parse(same.stdout).changed, true)
      assert.equal(readFileSync(outFile, 'utf8'), '## Release v0.4.14\n\n<!-- milestone-fixes -->\nFixes #481\n<!-- /milestone-fixes -->\n')
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('re-verifies close-on-main against the latest main tip before closing and skips fixes reverted after the push (P1-2)', async () => {
    const { dir, git, baseSha } = makeTempGitRepo()
    try {
      git(['remote', 'add', 'origin', dir])
      writeFileSync(join(dir, 'a.txt'), 'a\n')
      git(['add', '.'])
      git(['commit', '-m', 'fix: a\n\nFixes #701'])
      const fixSha = git(['rev-parse', 'HEAD'])
      writeFileSync(join(dir, 'b.txt'), 'b\n')
      git(['add', '.'])
      git(['commit', '-m', 'fix: b\n\nFixes #702'])
      const pushedSha = git(['rev-parse', 'HEAD'])
      // A later push to main reverts fix a before this run reaches its writes.
      git(['revert', '--no-edit', fixSha])
      writeFileSync(join(dir, 'c.txt'), 'c\n')
      git(['add', '.'])
      git(['commit', '-m', 'chore: unrelated'])

      const makeFetch = () => {
        const patched = []
        const posted = []
        const fetchImpl = async (url, init = {}) => {
          const method = init.method || 'GET'
          if (method === 'PATCH') patched.push(Number(url.split('/').pop()))
          if (method === 'POST') posted.push(url)
          const m = /\/issues\/(\d+)$/u.exec(url)
          if (method === 'GET' && m) return jsonResponse({ number: Number(m[1]), state: 'open' })
          return jsonResponse({ ok: true })
        }
        return { fetchImpl, patched, posted }
      }
      const common = { baseRef: baseSha, headRef: pushedSha, repo: 'Fei-Craft/DS-Bot', token: 'fake-token', cwd: dir }

      // Without the latest tip the pushed range alone would close both.
      const naive = makeFetch()
      const naiveRes = await closeMissedIssuesOnMain({ ...common, fetchImpl: naive.fetchImpl })
      assert.deepEqual(naive.patched, [701, 702])
      assert.deepEqual(naiveRes.closed.map((c) => c.issue), [701, 702])

      const live = makeFetch()
      const res = await closeMissedIssuesOnMain({
        ...common,
        fetchImpl: live.fetchImpl,
        resolveCurrentTip: () => resolveRemoteBranchTip({ remote: 'origin', branch: 'main', cwd: dir }),
      })
      assert.deepEqual(res.closed.map((c) => c.issue), [702])
      assert.deepEqual(res.skipped, [{ issue: 701, reason: 'not-fixed-at-main-tip' }])
      assert.deepEqual(live.patched, [702])
      assert.equal(live.posted.length, 1)

      // Unresolvable latest tip fails closed.
      const noTip = makeFetch()
      const noTipRes = await closeMissedIssuesOnMain({ ...common, fetchImpl: noTip.fetchImpl, resolveCurrentTip: async () => '' })
      assert.deepEqual(noTipRes.closed, [])
      assert.deepEqual(noTipRes.skipped.map((s) => s.reason), ['main-tip-unresolved', 'main-tip-unresolved'])
      assert.deepEqual(noTip.patched, [])
      assert.equal(resolveRemoteBranchTip({ remote: 'missing-remote', branch: 'main', cwd: dir }), '')

      // A force-pushed tip that no longer contains the pushed head fails closed.
      git(['checkout', '-b', 'rewritten', baseSha])
      writeFileSync(join(dir, 'd.txt'), 'd\n')
      git(['add', '.'])
      git(['commit', '-m', 'chore: rewritten history'])
      const rewrittenSha = git(['rev-parse', 'HEAD'])
      const forced = makeFetch()
      const forcedRes = await closeMissedIssuesOnMain({ ...common, fetchImpl: forced.fetchImpl, resolveCurrentTip: async () => rewrittenSha })
      assert.deepEqual(forcedRes.closed, [])
      assert.deepEqual(forcedRes.skipped.map((s) => s.reason), ['main-tip-diverged', 'main-tip-diverged'])
      assert.deepEqual(forced.patched, [])

      // Tip unchanged since the push: closes as before without re-collecting.
      const same = makeFetch()
      const sameRes = await closeMissedIssuesOnMain({ ...common, fetchImpl: same.fetchImpl, resolveCurrentTip: async () => pushedSha })
      assert.deepEqual(sameRes.closed.map((c) => c.issue), [701, 702])
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('strips Markdown emphasis before matching negated and positive closing directives (P1-3)', async () => {
    const ids = (text, repo = 'Fei-Craft/DS-Bot') => [...extractEffectiveClosingIssueNumbers(text, repo)].sort((a, b) => a - b)
    assert.deepEqual(ids('This change does **not** fix #123.'), [])
    assert.deepEqual(ids('This change does __not__ close #124.'), [])
    assert.deepEqual(ids('This change does *not* resolve #125.'), [])
    assert.deepEqual(ids('This change does _not_ fix #126.'), [])
    assert.deepEqual(ids('This change ~~does not~~ fix #127.'), [])
    assert.deepEqual(ids('It **does\nnot** fix #128.'), [])
    assert.deepEqual(ids('We ***never*** fix #129 here, nor #130.'), [])
    assert.deepEqual(ids('**Fixes #131**'), [131])
    assert.deepEqual(ids('snake_case_name fixes #132'), [132])
    assert.deepEqual(ids('Fixes my_org/my_repo#133', 'my_org/my_repo'), [133])
    assert.deepEqual(ids('Fixes other_org/repo#134'), [])

    const { dir, git, baseSha } = makeTempGitRepo()
    try {
      writeFileSync(join(dir, 'fix.txt'), 'fix\n')
      git(['add', '.'])
      git(['commit', '-m', 'fix: slice\n\nThis change does **not** fix #123.\n\nFixes #124'])
      const headSha = git(['rev-parse', 'HEAD'])
      const patched = []
      const fetchImpl = async (url, init = {}) => {
        const method = init.method || 'GET'
        if (method === 'PATCH') patched.push(Number(url.split('/').pop()))
        const m = /\/issues\/(\d+)$/u.exec(url)
        if (method === 'GET' && m) return jsonResponse({ number: Number(m[1]), state: 'open' })
        return jsonResponse({ ok: true })
      }
      const res = await closeMissedIssuesOnMain({ baseRef: baseSha, headRef: headSha, repo: 'Fei-Craft/DS-Bot', token: 'fake-token', cwd: dir, fetchImpl })
      assert.deepEqual(res.issues, [124])
      assert.deepEqual(patched, [124])
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('rewrites only real generated blocks: skips code/quote examples and safely clears blocks missing their end marker (P2-1)', () => {
    const autoBlock = (nums) => ['<!-- auto-fixes -->', ...nums.map((n) => `Fixes #${n}`), '<!-- /auto-fixes -->'].join('\n')
    const msBlock = (nums) => ['<!-- milestone-fixes -->', ...nums.map((n) => `Fixes #${n}`), '<!-- /milestone-fixes -->'].join('\n')

    // Documentation examples inside fenced, list-item, and indented code are user text.
    const doc = [
      'Docs:',
      '',
      '```md',
      autoBlock([1]),
      msBlock([2]),
      '```',
      '',
      '- ~~~',
      '  <!-- auto-fixes -->',
      '  Fixes #3',
      '  <!-- /auto-fixes -->',
      '  ~~~',
      '',
      'Indented example:',
      '',
      '    <!-- milestone-fixes -->',
      '    Fixes #4',
      '    <!-- /milestone-fixes -->',
      '',
    ].join('\n')
    assert.deepEqual(extractMilestoneFixesIssues(doc), [])
    assert.equal(reconcileMilestoneFixesBlock(doc, []), doc)
    assert.equal(reconcileAutoFixesBlock(doc, []), doc)
    assert.equal(reconcileAutoFixesBlock(doc, [9]), `${doc.trimEnd()}\n\n${autoBlock([9])}\n`)
    const withReal = `${doc.trimEnd()}\n\n${msBlock([5, 6])}\n\n${autoBlock([7])}\n`
    assert.deepEqual(extractMilestoneFixesIssues(withReal), [5, 6])
    assert.equal(reconcileAutoFixesBlock(withReal, [6]), `${doc.trimEnd()}\n\n${msBlock([6])}\n`)

    // Dangling start marker (end marker deleted): owned Fixes lines are cleared, user text stays.
    const danglingAuto = 'Intro\n\n<!-- auto-fixes -->\nFixes #10\nFixes #11\n\nUser notes: keep me. Fixes #12\n'
    assert.equal(reconcileAutoFixesBlock(danglingAuto, []), 'Intro\n\nUser notes: keep me. Fixes #12\n')
    assert.equal(
      reconcileAutoFixesBlock(danglingAuto, [11]),
      `Intro\n\n${autoBlock([11])}\n\nUser notes: keep me. Fixes #12\n`,
    )
    const danglingMs = 'Release\n\n<!-- milestone-fixes -->\nFixes #20\nFixes #21\n\nManual: thanks\n'
    assert.deepEqual(extractMilestoneFixesIssues(danglingMs), [20, 21])
    assert.equal(reconcileMilestoneFixesBlock(danglingMs, [21]), `Release\n\n${msBlock([21])}\n\nManual: thanks\n`)
    assert.equal(reconcileMilestoneFixesBlock(danglingMs, []), 'Release\n\nManual: thanks\n')
    assert.equal(reconcileAutoFixesBlock('<!-- auto-fixes -->\nFixes #13', []), '')

    // A dangling start never swallows user text up to a later complete block.
    const mixed = `A\n<!-- auto-fixes -->\nFixes #30\n\nUser text\n\n${autoBlock([31])}\n`
    assert.equal(reconcileAutoFixesBlock(mixed, [31]), `A\n\nUser text\n\n${autoBlock([31])}\n`)

    // An orphan end marker drops with its directly preceding generated lines only.
    assert.equal(reconcileAutoFixesBlock('Notes\n\nFixes #40\n<!-- /auto-fixes -->\nTail\n', []), 'Notes\n\nTail\n')
  })

  it('drops a merged PR title/body as closing evidence once the fix commits it introduced are reverted, even though its merge commit stays (P1-1)', async () => {
    const { dir, git } = makeTempGitRepo()
    try {
      git(['checkout', '-b', 'fix/500'])
      writeFileSync(join(dir, 'fix.txt'), 'fix\n')
      git(['add', '.'])
      git(['commit', '-m', 'fix: thing'])
      const fixSha = git(['rev-parse', 'HEAD'])
      git(['checkout', 'main'])
      git(['merge', '--no-ff', 'fix/500', '-m', 'Merge pull request #500 from Fei-Craft/fix/500\n\nfix: thing'])
      const mergeSha = git(['rev-parse', 'HEAD'])
      // The PR's own fix commit is reverted directly on main; the merge commit stays in history.
      git(['revert', '--no-edit', fixSha])
      const revertSha = git(['rev-parse', 'HEAD'])

      const prFixtures = {
        500: makeGraphqlPr({ number: 500, mergeCommitSha: mergeSha, title: 'fix: thing', body: 'Fixes #5000' }),
      }
      const fetchImpl = async (url, init = {}) => handleGraphqlPrQuery(init.body, prFixtures)
      const collect = () => collectClosingIssuesForRelease({
        baseRef: 'origin/main',
        headRef: 'HEAD',
        repo: 'Fei-Craft/DS-Bot',
        token: 'fake-token',
        cwd: dir,
        fetchImpl,
      })

      const reverted = await collect()
      assert.deepEqual(reverted.issues, [], 'a PR whose introduced fix commits were reverted must not close issues')
      assert.ok(
        reverted.skippedPrs.some((s) => s.pr === 500 && s.reason === 'pr-commits-reverted'),
        `PR #500 must be skipped as pr-commits-reverted, got ${JSON.stringify(reverted.skippedPrs)}`,
      )

      // Re-applying the fix (revert of the revert) restores the PR's evidence.
      git(['revert', '--no-edit', revertSha])
      const reapplied = await collect()
      assert.deepEqual(reapplied.issues, [5000])
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('shares one generated-block locator across both writers: blank lines after a dangling marker, fail-closed ownership, and fenced examples (P1-2)', async () => {
    const mod = await import('../../scripts/release-auto-fixes.mjs')
    const msBlock = (nums) => ['<!-- milestone-fixes -->', ...nums.map((n) => `Fixes #${n}`), '<!-- /milestone-fixes -->'].join('\n')

    // A dangling start marker followed by a blank line still owns the generated Fixes lines.
    assert.equal(reconcileAutoFixesBlock('Intro\n\n<!-- auto-fixes -->\n\nFixes #10\nFixes #11\n', []), 'Intro\n')
    assert.equal(reconcileMilestoneFixesBlock('Intro\n\n<!-- milestone-fixes -->\n\nFixes #12\n\nManual: thanks\n', []), 'Intro\n\nManual: thanks\n')

    // Non-Fixes text glued to a dangling block makes ownership ambiguous: abort instead of guessing.
    const glued = 'Intro\n\n<!-- milestone-fixes -->\nFixes #20\nUser note right below\n'
    assert.throws(() => reconcileMilestoneFixesBlock(glued, []), (err) => err.code === 'AMBIGUOUS_GENERATED_BLOCK')
    assert.throws(() => reconcileAutoFixesBlock(glued, [1]), (err) => err.code === 'AMBIGUOUS_GENERATED_BLOCK')
    const interleaved = `${'<!-- auto-fixes -->'}\nFixes #21\nhuman edit\nFixes #22\n<!-- /auto-fixes -->\n`
    assert.throws(() => reconcileAutoFixesBlock(interleaved, []), (err) => err.code === 'AMBIGUOUS_GENERATED_BLOCK')

    // cut-release writes the milestone block through the same locator: fenced examples survive.
    assert.equal(typeof mod.applyReleaseBodyMarkers, 'function', 'release-auto-fixes.mjs must export applyReleaseBodyMarkers for cut-release')
    const example = ['Docs:', '', '```md', msBlock([1]), '```', ''].join('\n')
    const withReal = `${example}\n${msBlock([2, 3])}\n`
    assert.equal(
      mod.applyReleaseBodyMarkers(withReal, { mode: 'stable', milestoneIssues: [3, 4] }),
      `${example}\n${msBlock([3, 4])}\n`,
    )
    assert.equal(mod.applyReleaseBodyMarkers(withReal, { mode: 'stable', milestoneIssues: [] }), `${example.trimEnd()}\n`)
    assert.equal(mod.applyReleaseBodyMarkers(example, { mode: 'stable', milestoneIssues: [5] }), `${example.trimEnd()}\n\n${msBlock([5])}\n`)
    assert.equal(
      mod.applyReleaseBodyMarkers('## Release\n', { mode: 'daily', milestoneIssues: [6] }),
      `## Release\n\n<!-- daily-train -->\n\n${msBlock([6])}\n`,
    )
    assert.equal(
      mod.applyReleaseBodyMarkers('## Release\n\n<!-- daily-train -->\n', { mode: 'stable', milestoneIssues: [] }),
      '## Release\n',
    )
    assert.throws(() => mod.applyReleaseBodyMarkers(glued, { mode: 'stable', milestoneIssues: [7] }), (err) => err.code === 'AMBIGUOUS_GENERATED_BLOCK')

    // CLI: cut-release mode writes via the shared locator; reconcile-body aborts on ambiguity.
    const dir = mkdtempSync(join(tmpdir(), 'dsb-shared-locator-'))
    try {
      const script = join(import.meta.dirname, '../../scripts/release-auto-fixes.mjs')
      const inFile = join(dir, 'in.md')
      const outFile = join(dir, 'out.md')
      writeFileSync(inFile, withReal)
      const apply = spawnSync(process.execPath, [
        script, '--mode', 'apply-release-markers', '--body-file', inFile, '--out-file', outFile,
        '--release-mode', 'stable', '--milestone-issues', '3 4',
      ], { cwd: dir, encoding: 'utf8' })
      assert.equal(apply.status, 0, apply.stderr)
      assert.equal(readFileSync(outFile, 'utf8'), `${example}\n${msBlock([3, 4])}\n`)

      writeFileSync(inFile, glued)
      const applyAmbiguous = spawnSync(process.execPath, [
        script, '--mode', 'apply-release-markers', '--body-file', inFile, '--out-file', outFile,
        '--release-mode', 'stable', '--milestone-issues', '7',
      ], { cwd: dir, encoding: 'utf8' })
      assert.notEqual(applyAmbiguous.status, 0, 'cut-release must refuse to write an ambiguous body')

      const reconcile = spawnSync(process.execPath, [
        script, '--mode', 'reconcile-body', '--body-file', inFile, '--out-file', outFile,
        '--issues', '1', '--repo', 'Fei-Craft/DS-Bot', '--json',
      ], { cwd: dir, encoding: 'utf8' })
      assert.equal(reconcile.status, 0, reconcile.stderr)
      const summary = JSON.parse(reconcile.stdout)
      assert.equal(summary.changed, false)
      assert.equal(summary.aborted, true)
      assert.equal(summary.reason, 'ambiguous-generated-block')
      assert.equal(readFileSync(outFile, 'utf8'), glued)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('close-on-main re-reads the main tip after re-verification, closes first, and only comments after the close succeeds (P1-3)', async () => {
    const { dir, git, baseSha } = makeTempGitRepo()
    try {
      writeFileSync(join(dir, 'a.txt'), 'a\n')
      git(['add', '.'])
      git(['commit', '-m', 'fix: a\n\nFixes #801'])
      const fixSha = git(['rev-parse', 'HEAD'])
      writeFileSync(join(dir, 'b.txt'), 'b\n')
      git(['add', '.'])
      git(['commit', '-m', 'fix: b\n\nFixes #802'])
      const pushedSha = git(['rev-parse', 'HEAD'])
      writeFileSync(join(dir, 'c.txt'), 'c\n')
      git(['add', '.'])
      git(['commit', '-m', 'chore: unrelated'])
      const movedTip = git(['rev-parse', 'HEAD'])
      // While the run re-verified at movedTip, main advanced again with a revert of fix a.
      git(['revert', '--no-edit', fixSha])
      const revertTip = git(['rev-parse', 'HEAD'])

      const makeFetch = ({ failPatchFor = null } = {}) => {
        const calls = []
        const fetchImpl = async (url, init = {}) => {
          const method = init.method || 'GET'
          const num = Number(/\/issues\/(\d+)/u.exec(url)?.[1] || 0)
          if (method !== 'GET') calls.push(`${method} ${num}`)
          if (method === 'PATCH' && num === failPatchFor) return jsonResponse({ message: 'Forbidden' }, 403)
          if (method === 'GET' && num) return jsonResponse({ number: num, state: 'open' })
          return jsonResponse({ ok: true })
        }
        return { fetchImpl, calls }
      }
      const common = { baseRef: baseSha, headRef: pushedSha, repo: 'Fei-Craft/DS-Bot', token: 'fake-token', cwd: dir }

      // First tip read sees movedTip (still fixed); every later read sees the revert.
      let tipReads = 0
      const live = makeFetch()
      const res = await closeMissedIssuesOnMain({
        ...common,
        fetchImpl: live.fetchImpl,
        resolveCurrentTip: async () => {
          tipReads += 1
          return tipReads === 1 ? movedTip : revertTip
        },
      })
      assert.deepEqual(res.skipped, [{ issue: 801, reason: 'not-fixed-at-main-tip' }])
      assert.deepEqual(res.closed.map((c) => c.issue), [802])
      // Close first, then comment.
      assert.deepEqual(live.calls, ['PATCH 802', 'POST 802'])

      // A failed close never leaves a "closed" comment behind, records close-failed, and continues.
      const failing = makeFetch({ failPatchFor: 801 })
      const failedRes = await closeMissedIssuesOnMain({ ...common, fetchImpl: failing.fetchImpl, resolveCurrentTip: async () => pushedSha })
      assert.deepEqual(failing.calls, ['PATCH 801', 'PATCH 802', 'POST 802'])
      assert.deepEqual(failedRes.closed.map((c) => c.issue), [802])
      assert.equal(failedRes.skipped.length, 1)
      assert.equal(failedRes.skipped[0].issue, 801)
      assert.equal(failedRes.skipped[0].reason, 'close-failed')
      assert.match(failedRes.skipped[0].error || '', /GitHub API 403/u)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('uses an effective-revert graph instead of parity toggles so two reverts need two re-reverts (R6-1)', () => {
    const { dir, git, baseSha } = makeTempGitRepo()
    try {
      // Original fix commit C.
      writeFileSync(join(dir, 'fix.txt'), 'v1\n')
      git(['add', '.'])
      git(['commit', '-m', 'fix: issue 601\n\nFixes #601'])
      const fixSha = git(['rev-parse', 'HEAD'])

      // First revert R1 of C.
      git(['revert', '--no-edit', fixSha])
      const r1Sha = git(['rev-parse', 'HEAD'])

      // Second independent revert commit R2 also pointing at C (e.g. from another branch).
      writeFileSync(join(dir, 'note.txt'), 'second revert\n')
      git(['add', '.'])
      git(['commit', '-m', `Revert "fix: issue 601"\n\nThis reverts commit ${fixSha}.`])
      const r2Sha = git(['rev-parse', 'HEAD'])

      // Under parity toggle, two reverts would wrongly flip C back to active!
      const twoReverts = analyzeGitReleaseRange({ baseRef: baseSha, headRef: 'HEAD', repo: 'Fei-Craft/DS-Bot', cwd: dir })
      assert.ok(twoReverts.revertedShas.has(fixSha), 'two active reverts must keep original commit reverted')

      // Reverting only R1 leaves R2 active, so C must remain reverted.
      git(['revert', '--no-edit', r1Sha])
      const oneReRevert = analyzeGitReleaseRange({ baseRef: baseSha, headRef: 'HEAD', repo: 'Fei-Craft/DS-Bot', cwd: dir })
      assert.ok(oneReRevert.revertedShas.has(r1Sha))
      assert.ok(oneReRevert.revertedShas.has(fixSha), 'original commit must stay reverted while R2 is still active')

      // Reverting R2 as well restores C (all reverts pointing at C are now effectively reverted).
      git(['revert', '--no-edit', r2Sha])
      const bothReReverted = analyzeGitReleaseRange({ baseRef: baseSha, headRef: 'HEAD', repo: 'Fei-Craft/DS-Bot', cwd: dir })
      assert.ok(bothReReverted.revertedShas.has(r1Sha))
      assert.ok(bothReReverted.revertedShas.has(r2Sha))
      assert.ok(!bothReReverted.revertedShas.has(fixSha), 'original commit is restored once every revert pointing at it is undone')
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('revokes copied PR Fixes #N in the merge commit message when the PR commits are reverted, while preserving branch-internal WIP reverts (R6-2)', async () => {
    const { dir, git } = makeTempGitRepo()
    try {
      // PR #510: its merge commit message copies `Fixes #5100` (just like GitHub merge commits),
      // and its fix commit is later reverted directly on main.
      git(['checkout', '-b', 'fix/510'])
      writeFileSync(join(dir, 'pr510.txt'), 'fix\n')
      git(['add', '.'])
      git(['commit', '-m', 'fix: part 1'])
      const fix510Sha = git(['rev-parse', 'HEAD'])
      writeFileSync(join(dir, 'pr510-other.txt'), 'independent\n')
      git(['add', '.'])
      git(['commit', '-m', 'fix: independent commit\n\nFixes #5101'])
      git(['checkout', 'main'])
      git(['merge', '--no-ff', 'fix/510', '-m', 'Merge pull request #510 from Fei-Craft/fix/510\n\nfix: crash\n\nFixes #5100'])
      const merge510Sha = git(['rev-parse', 'HEAD'])
      // Revert only fix510Sha on main; the merge commit stays in history.
      git(['revert', '--no-edit', fix510Sha])
      const revert510Sha = git(['rev-parse', 'HEAD'])

      // PR #511: has a WIP commit reverted INSIDE its own branch before merge.
      // That branch-internal revert must NOT revoke PR #511.
      git(['checkout', '-b', 'fix/511'])
      writeFileSync(join(dir, 'wip.txt'), 'wip\n')
      git(['add', '.'])
      git(['commit', '-m', 'wip: bad attempt'])
      const wipSha = git(['rev-parse', 'HEAD'])
      git(['revert', '--no-edit', wipSha])
      writeFileSync(join(dir, 'good.txt'), 'good\n')
      git(['add', '.'])
      git(['commit', '-m', 'fix: real fix'])
      git(['checkout', 'main'])
      git(['merge', '--no-ff', 'fix/511', '-m', 'Merge pull request #511 from Fei-Craft/fix/511\n\nfix: real fix\n\nFixes #5110'])
      const merge511Sha = git(['rev-parse', 'HEAD'])

      const prFixtures = {
        510: makeGraphqlPr({ number: 510, mergeCommitSha: merge510Sha, title: 'fix: crash', body: 'Fixes #5100' }),
        511: makeGraphqlPr({ number: 511, mergeCommitSha: merge511Sha, title: 'fix: real fix', body: 'Fixes #5110' }),
      }
      const fetchImpl = async (url, init = {}) => handleGraphqlPrQuery(init.body, prFixtures)
      const collect = () => collectClosingIssuesForRelease({
        baseRef: 'origin/main',
        headRef: 'HEAD',
        repo: 'Fei-Craft/DS-Bot',
        token: 'fake-token',
        cwd: dir,
        fetchImpl,
      })

      const res = await collect()
      // #5100 must NOT leak from merge510Sha's commit message or PR #510 body;
      // #5101 (unreverted independent commit) and #5110 (branch-internal WIP revert) still count.
      assert.deepEqual(res.issues, [5101, 5110])
      assert.ok(res.skippedPrs.some((s) => s.pr === 510 && s.reason === 'pr-commits-reverted'))
      assert.ok(!res.skippedPrs.some((s) => s.pr === 511))

      // Re-reverting revert510Sha restores PR #510 and #5100.
      git(['revert', '--no-edit', revert510Sha])
      const restored = await collect()
      assert.deepEqual(restored.issues, [5100, 5101, 5110])
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('reconcile-body --fail-on-abort returns a non-zero exit code when aborted (R6-3)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsb-fail-on-abort-'))
    try {
      const script = join(import.meta.dirname, '../../scripts/release-auto-fixes.mjs')
      const inFile = join(dir, 'in.md')
      const outFile = join(dir, 'out.md')
      const glued = 'Intro\n\n<!-- auto-fixes -->\nFixes #20\nGlued human text\n'
      writeFileSync(inFile, glued)

      const res = spawnSync(process.execPath, [
        script, '--mode', 'reconcile-body', '--body-file', inFile, '--out-file', outFile,
        '--issues', '20', '--repo', 'Fei-Craft/DS-Bot', '--fail-on-abort', '--json',
      ], { cwd: dir, encoding: 'utf8' })
      assert.notEqual(res.status, 0, '--fail-on-abort must exit non-zero on ambiguous block')
      const summary = JSON.parse(res.stdout)
      assert.equal(summary.aborted, true)
      assert.equal(summary.reason, 'ambiguous-generated-block')
      assert.match(res.stderr, /::error::Refusing to rewrite the PR body/u)
      assert.equal(readFileSync(outFile, 'utf8'), glued)

      // Also exits non-zero when aborted due to head-moved.
      const moved = spawnSync(process.execPath, [
        script, '--mode', 'reconcile-body', '--body-file', inFile, '--out-file', outFile,
        '--issues', '20', '--repo', 'Fei-Craft/DS-Bot',
        '--expected-head-sha', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        '--current-head-sha', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        '--fail-on-abort', '--json',
      ], { cwd: dir, encoding: 'utf8' })
      assert.notEqual(moved.status, 0, '--fail-on-abort must exit non-zero on head-moved')
      assert.equal(JSON.parse(moved.stdout).aborted, true)
      assert.equal(JSON.parse(moved.stdout).reason, 'head-moved')
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('never retries a failed close PATCH on 5xx in close-on-main while still retrying read-only GET (R6-4)', async () => {
    const { dir, git, baseSha } = makeTempGitRepo()
    try {
      writeFileSync(join(dir, 'a.txt'), 'a\n')
      git(['add', '.'])
      git(['commit', '-m', 'fix: a\n\nFixes #901'])
      writeFileSync(join(dir, 'b.txt'), 'b\n')
      git(['add', '.'])
      git(['commit', '-m', 'fix: b\n\nFixes #902'])
      const headSha = git(['rev-parse', 'HEAD'])

      const calls = []
      let retriedGet = false
      const fetchImpl = async (url, init = {}) => {
        const method = init.method || 'GET'
        const num = Number(/\/issues\/(\d+)/u.exec(url)?.[1] || 0)
        calls.push(`${method} ${num}`)
        if (method === 'GET' && num === 901 && !retriedGet) {
          retriedGet = true
          return jsonResponse({ message: 'Transient 502' }, 502)
        }
        if (method === 'PATCH' && num === 901) {
          return jsonResponse({ message: 'Bad Gateway' }, 502)
        }
        if (method === 'GET' && num) return jsonResponse({ number: num, state: 'open' })
        return jsonResponse({ ok: true })
      }

      const res = await closeMissedIssuesOnMain({
        baseRef: baseSha,
        headRef: headSha,
        repo: 'Fei-Craft/DS-Bot',
        token: 'fake-token',
        cwd: dir,
        fetchImpl,
        resolveCurrentTip: async () => headSha,
      })
      assert.equal(retriedGet, true, 'read-only GET should retry once on 502')
      // #901 GET retried twice, PATCH attempted strictly ONCE (no retry!), no POST for #901;
      // #902 still closed and commented.
      assert.deepEqual(calls, ['GET 901', 'GET 901', 'PATCH 901', 'GET 902', 'PATCH 902', 'POST 902'])
      assert.deepEqual(res.closed.map((c) => c.issue), [902])
      assert.equal(res.skipped.length, 1)
      assert.equal(res.skipped[0].issue, 901)
      assert.equal(res.skipped[0].reason, 'close-failed')
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('stripGeneratedFixesBlocks shares locateGeneratedBlocks (orphan end markers, dangling starts, and <pre> examples) (R6-7 / R6-8)', () => {
    // Orphan end marker: strips the generated Fixes lines right above it without touching human text.
    const orphanEnd = 'Release notes.\n\nFixes #100\nFixes #101\n<!-- /auto-fixes -->\n\nHuman: Fixes #200\n'
    assert.deepEqual(
      [...extractEffectiveClosingIssueNumbers(stripGeneratedFixesBlocks(orphanEnd), 'Fei-Craft/DS-Bot')],
      [200],
    )

    // Dangling start marker: strips only its generated Fixes lines, preserving human text after a blank line.
    const danglingStart = 'Intro\n\n<!-- auto-fixes -->\nFixes #102\n\nHuman: Fixes #201\n'
    assert.deepEqual(
      [...extractEffectiveClosingIssueNumbers(stripGeneratedFixesBlocks(danglingStart), 'Fei-Craft/DS-Bot')],
      [201],
    )

    // Markers inside `<pre>` (including `<pre>` with `<!-- </pre> -->` comment) are ignored by both
    // evidence stripping and body rewriters.
    const preExample = [
      'Docs:',
      '',
      '<pre>',
      '<!-- </pre> -->',
      '<!-- auto-fixes -->',
      'Fixes #300',
      '<!-- /auto-fixes -->',
      '<!-- milestone-fixes -->',
      'Fixes #301',
      '<!-- /milestone-fixes -->',
      '</pre>',
      '',
      'Human: Fixes #302',
    ].join('\n')
    assert.equal(stripGeneratedFixesBlocks(preExample), preExample)
    assert.deepEqual(
      [...extractEffectiveClosingIssueNumbers(stripGeneratedFixesBlocks(preExample), 'Fei-Craft/DS-Bot')],
      [302],
    )
    const reconciled = reconcileAutoFixesBlock(`${preExample}\n`, [302, 303], 'Fei-Craft/DS-Bot')
    assert.ok(reconciled.includes('<pre>\n<!-- </pre> -->\n<!-- auto-fixes -->\nFixes #300\n<!-- /auto-fixes -->'))
    assert.match(reconciled, /<\/pre>\n\nHuman: Fixes #302\n\n<!-- auto-fixes -->\nFixes #303\n<!-- \/auto-fixes -->\n$/u)
    const withMilestone = applyReleaseBodyMarkers(`${preExample}\n`, { mode: 'stable', milestoneIssues: [305] })
    assert.ok(withMilestone.includes('<pre>\n<!-- </pre> -->\n<!-- auto-fixes -->\nFixes #300\n<!-- /auto-fixes -->\n<!-- milestone-fixes -->\nFixes #301\n<!-- /milestone-fixes -->\n</pre>'))
    assert.match(withMilestone, /Human: Fixes #302\n\n<!-- milestone-fixes -->\nFixes #305\n<!-- \/milestone-fixes -->\n$/u)
  })

  it('reverting an outer PR that back-merged dev does not undo earlier dev reverts or unrelated dev commits (R7)', async () => {
    const { dir, git } = makeTempGitRepo()
    try {
      writeFileSync(join(dir, 'base.txt'), 'base\n')
      git(['add', '.'])
      git(['commit', '-m', 'chore: base'])
      const baseSha = git(['rev-parse', 'HEAD'])

      // Start feature branch `x` before PR #9 / PR #10 land on `dev`.
      git(['checkout', '-b', 'feat-x'])
      writeFileSync(join(dir, 'x.txt'), 'x1\n')
      git(['add', '.'])
      git(['commit', '-m', 'feat: x work'])

      // Unrelated PR #9 (`Fixes #90`) merges to `dev`.
      git(['checkout', 'main'])
      git(['checkout', '-b', 'pr-9'])
      writeFileSync(join(dir, 'p9.txt'), 'p9\n')
      git(['add', '.'])
      git(['commit', '-m', 'fix: pr 9\n\nFixes #90'])
      git(['checkout', 'main'])
      git(['merge', '--no-ff', 'pr-9', '-m', 'Merge pull request #9 from Fei-Craft/pr-9\n\nfix: pr 9\n\nFixes #90'])

      // PR #10 (`Fixes #100`) merges to `dev`, then is reverted directly on `dev` by commit `R`.
      git(['checkout', '-b', 'pr-10'])
      writeFileSync(join(dir, 'p10.txt'), 'p10\n')
      git(['add', '.'])
      git(['commit', '-m', 'fix: pr 10\n\nFixes #100'])
      git(['checkout', 'main'])
      git(['merge', '--no-ff', 'pr-10', '-m', 'Merge pull request #10 from Fei-Craft/pr-10\n\nfix: pr 10\n\nFixes #100'])
      const pr10MergeSha = git(['rev-parse', 'HEAD'])
      git(['revert', '--no-edit', '-m', '1', pr10MergeSha])

      // Feature branch `x` back-merges `main` (pulling in PR #9, PR #10, and `R`), then merges to
      // `main` as PR #11 (`Fixes #110`), and PR #11 is later reverted on `main`.
      git(['checkout', 'feat-x'])
      git(['merge', '--no-ff', 'main', '-m', 'Merge branch \'main\' into feat-x'])
      writeFileSync(join(dir, 'x2.txt'), 'x2\n')
      git(['add', '.'])
      git(['commit', '-m', 'feat: x follow-up'])
      git(['checkout', 'main'])
      git(['merge', '--no-ff', 'feat-x', '-m', 'Merge pull request #11 from Fei-Craft/feat-x\n\nfeat: x\n\nFixes #110'])
      const pr11MergeSha = git(['rev-parse', 'HEAD'])
      git(['revert', '--no-edit', '-m', '1', pr11MergeSha])
      const headSha = git(['rev-parse', 'HEAD'])

      const analysis = analyzeGitReleaseRange({ baseRef: baseSha, headRef: headSha, cwd: dir })
      assert.equal(analysis.revertedPrNumbers.has(11), true, 'PR #11 was directly reverted')
      assert.equal(analysis.revertedPrNumbers.has(10), true, 'PR #10 must remain reverted despite reverting PR #11')
      assert.equal(analysis.revertedPrNumbers.has(9), false, 'unrelated PR #9 on main must stay active')

      const mergedPrs = collectMergedPrNumbersFromGit({
        baseRef: baseSha,
        headRef: headSha,
        commits: analysis.commits,
        revertedShas: analysis.revertedShas,
        revertedPrNumbers: analysis.revertedPrNumbers,
        cwd: dir,
      })
      assert.deepEqual([...mergedPrs], [9])

      const res = await collectClosingIssuesForRelease({
        baseRef: baseSha,
        headRef: headSha,
        repo: 'Fei-Craft/DS-Bot',
        cwd: dir,
      })
      assert.deepEqual(res.issues, [90])
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})
