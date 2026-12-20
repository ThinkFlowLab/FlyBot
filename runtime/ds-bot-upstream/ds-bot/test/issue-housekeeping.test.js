import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  STALE_MARKER,
  collectOpenPrReferencedIssues,
  evaluateDuplicateIssue,
  evaluateNeedsInfoIssue,
  extractCanonicalIssueNumbers,
  extractIssueNumbersFromBranchName,
  fetchIssueNativeLinkedOpenPrs,
  isIssuePinned,
  paginate,
  runIssueHousekeeping,
} from '../../scripts/issue-housekeeping.mjs'

const NOW = new Date('2026-12-18T00:00:00Z')
const daysAgo = (d) => new Date(NOW.getTime() - d * 24 * 60 * 60 * 1000).toISOString()

function jsonResp(payload, status = 200, headers = {}) {
  const h = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => h.get(String(k).toLowerCase()) || '' },
    text: async () => JSON.stringify(payload),
  }
}

describe('issue-housekeeping', () => {
  it('warns inactive needs-info after 7 days, closes 7 days after trusted warning, rejects spoofed/quoted markers, and stops once author replies', () => {
    const baseIssue = {
      number: 100,
      state: 'open',
      user: { login: 'reporter' },
      created_at: daysAgo(20),
      labels: [{ name: 'bug' }, { name: 'P2' }, { name: 'needs-info' }],
    }

    // Missing labeled(needs-info) event -> fail-closed skip
    assert.equal(
      evaluateNeedsInfoIssue({ issue: baseIssue, events: [], now: NOW }).reason,
      'missing-labeled-event',
    )

    // 5 days inactive -> skip
    assert.equal(
      evaluateNeedsInfoIssue({
        issue: baseIssue,
        events: [{ event: 'labeled', label: { name: 'needs-info' }, created_at: daysAgo(5) }],
        now: NOW,
      }).action,
      'skip',
    )

    // 8 days inactive -> warn
    assert.equal(
      evaluateNeedsInfoIssue({
        issue: baseIssue,
        events: [{ event: 'labeled', label: { name: 'needs-info' }, created_at: daysAgo(8) }],
        now: NOW,
      }).action,
      'warn',
    )

    // External user spoofs STALE_MARKER on day 1 -> ignored, does NOT trigger early close on day 9
    assert.equal(
      evaluateNeedsInfoIssue({
        issue: baseIssue,
        events: [{ event: 'labeled', label: { name: 'needs-info' }, created_at: daysAgo(9) }],
        comments: [{
          created_at: daysAgo(8),
          user: { login: 'random-user' },
          author_association: 'NONE',
          body: `${STALE_MARKER}\nfake`,
        }],
        now: NOW,
      }).action,
      'warn',
    )

    // Trusted bot warned 8 days ago, no reply -> close
    assert.equal(
      evaluateNeedsInfoIssue({
        issue: baseIssue,
        events: [{ event: 'labeled', label: { name: 'needs-info' }, created_at: daysAgo(16) }],
        comments: [{
          created_at: daysAgo(8),
          user: { login: 'github-actions[bot]' },
          author_association: 'NONE',
          body: `${STALE_MARKER}\nreminder`,
        }],
        now: NOW,
      }).action,
      'close',
    )

    // Reporter quote-replies with `> <!-- dsbot-stale-needs-info:v1 -->` 10 days ago -> must skip as author-replied-awaiting-triage, NEVER close!
    const quoteReply = evaluateNeedsInfoIssue({
      issue: baseIssue,
      events: [{ event: 'labeled', label: { name: 'needs-info' }, created_at: daysAgo(20) }],
      comments: [
        {
          created_at: daysAgo(12),
          user: { login: 'github-actions[bot]' },
          author_association: 'NONE',
          body: `${STALE_MARKER}\nreminder`,
        },
        {
          created_at: daysAgo(10),
          user: { login: 'reporter' },
          author_association: 'NONE',
          body: `> ${STALE_MARKER}\n> reminder\n\nHere are my logs!`,
        },
      ],
      now: NOW,
    })
    assert.equal(quoteReply.action, 'skip')
    assert.equal(quoteReply.reason, 'author-replied-awaiting-triage')

    // Auto-closed issue reopened 2 days ago resets warning window (must NOT immediately re-close!)
    const reopened = evaluateNeedsInfoIssue({
      issue: baseIssue,
      events: [
        { event: 'labeled', label: { name: 'needs-info' }, created_at: daysAgo(30) },
        { event: 'reopened', created_at: daysAgo(2) },
      ],
      comments: [
        {
          created_at: daysAgo(20),
          user: { login: 'github-actions[bot]' },
          author_association: 'NONE',
          body: `${STALE_MARKER}\nold reminder before close`,
        },
      ],
      now: NOW,
    })
    assert.equal(reopened.action, 'skip')
    assert.equal(reopened.reason, 'recently-active')

    // Reopened 8 days ago with only the pre-close warning -> must re-warn, NOT immediately close!
    const reopenedWarn = evaluateNeedsInfoIssue({
      issue: baseIssue,
      events: [
        { event: 'labeled', label: { name: 'needs-info' }, created_at: daysAgo(30) },
        { event: 'reopened', created_at: daysAgo(8) },
      ],
      comments: [
        {
          created_at: daysAgo(20),
          user: { login: 'github-actions[bot]' },
          author_association: 'NONE',
          body: `${STALE_MARKER}\nold reminder before close`,
        },
      ],
      now: NOW,
    })
    assert.equal(reopenedWarn.action, 'warn')
    assert.equal(reopenedWarn.reason, 'inactive-needs-info')

    // Reopen-with-comment on the exact same second must recognize author reply and skip
    const sameSecondReopen = evaluateNeedsInfoIssue({
      issue: baseIssue,
      events: [
        { event: 'labeled', label: { name: 'needs-info' }, created_at: daysAgo(30) },
        { event: 'reopened', created_at: daysAgo(10) },
      ],
      comments: [
        {
          created_at: daysAgo(20),
          user: { login: 'github-actions[bot]' },
          author_association: 'NONE',
          body: `${STALE_MARKER}\nold reminder`,
        },
        {
          created_at: daysAgo(10),
          user: { login: 'reporter' },
          author_association: 'NONE',
          body: 'Reopened with fresh logs.',
        },
      ],
      now: NOW,
    })
    assert.equal(sameSecondReopen.action, 'skip')
    assert.equal(sameSecondReopen.reason, 'author-replied-awaiting-triage')

    // Reopened 16 days ago with a NEW trusted warning 8 days ago -> closes after the fresh grace period
    const reopenedClose = evaluateNeedsInfoIssue({
      issue: baseIssue,
      events: [
        { event: 'labeled', label: { name: 'needs-info' }, created_at: daysAgo(40) },
        { event: 'reopened', created_at: daysAgo(16) },
      ],
      comments: [
        {
          created_at: daysAgo(30),
          user: { login: 'github-actions[bot]' },
          author_association: 'NONE',
          body: `${STALE_MARKER}\nold reminder`,
        },
        {
          created_at: daysAgo(8),
          user: { login: 'github-actions[bot]' },
          author_association: 'NONE',
          body: `${STALE_MARKER}\nnew reminder after reopen`,
        },
      ],
      now: NOW,
    })
    assert.equal(reopenedClose.action, 'close')
    assert.equal(reopenedClose.reason, 'expired-after-warning')

    // Malformed reopened timestamp fails closed
    const badReopen = evaluateNeedsInfoIssue({
      issue: baseIssue,
      events: [
        { event: 'labeled', label: { name: 'needs-info' }, created_at: daysAgo(30) },
        { event: 'reopened', created_at: 'not-a-date' },
      ],
      now: NOW,
    })
    assert.equal(badReopen.action, 'skip')
    assert.equal(badReopen.reason, 'invalid-reopened-event')
  })

  it('protects GitHub-pinned issues (without pinned label) and open PR fix/feat branches across both housekeeping paths', () => {
    // Pin event helper edge cases
    assert.equal(isIssuePinned([]), false)
    assert.equal(isIssuePinned([{ event: 'pinned', created_at: daysAgo(5) }]), true)
    assert.equal(isIssuePinned([
      { event: 'pinned', created_at: daysAgo(10) },
      { event: 'unpinned', created_at: daysAgo(5) },
    ]), false)
    assert.equal(isIssuePinned([
      { event: 'pinned', created_at: daysAgo(10) },
      { event: 'unpinned', created_at: daysAgo(5) },
      { event: 'pinned', created_at: daysAgo(1) },
    ]), true)
    assert.equal(isIssuePinned([
      { event: 'unpinned', created_at: daysAgo(5) },
      { event: 'pinned', created_at: daysAgo(10) },
    ]), false)
    assert.equal(isIssuePinned([{ event: 'pinned' }]), true)

    // Pinned needs-info issue (no `pinned` label!) must be skipped even after expired warning
    const pinnedNeedsInfo = evaluateNeedsInfoIssue({
      issue: {
        number: 210,
        state: 'open',
        user: { login: 'reporter' },
        created_at: daysAgo(30),
        labels: [{ name: 'needs-info' }, { name: 'P2' }],
      },
      events: [
        { event: 'labeled', label: { name: 'needs-info' }, created_at: daysAgo(25) },
        { event: 'pinned', created_at: daysAgo(20) },
      ],
      comments: [
        {
          created_at: daysAgo(10),
          user: { login: 'github-actions[bot]' },
          author_association: 'NONE',
          body: `${STALE_MARKER}\nreminder`,
        },
      ],
      now: NOW,
    })
    assert.equal(pinnedNeedsInfo.action, 'skip')
    assert.equal(pinnedNeedsInfo.reason, 'pinned-issue')

    // Once unpinned, needs-info evaluation resumes normally
    const unpinnedNeedsInfo = evaluateNeedsInfoIssue({
      issue: {
        number: 210,
        state: 'open',
        user: { login: 'reporter' },
        created_at: daysAgo(30),
        labels: [{ name: 'needs-info' }, { name: 'P2' }],
      },
      events: [
        { event: 'labeled', label: { name: 'needs-info' }, created_at: daysAgo(25) },
        { event: 'pinned', created_at: daysAgo(20) },
        { event: 'unpinned', created_at: daysAgo(15) },
      ],
      comments: [
        {
          created_at: daysAgo(10),
          user: { login: 'github-actions[bot]' },
          author_association: 'NONE',
          body: `${STALE_MARKER}\nreminder`,
        },
      ],
      now: NOW,
    })
    assert.equal(unpinnedNeedsInfo.action, 'close')

    // Pinned duplicate issue (no `pinned` label!) must be skipped even when canonical is completed
    const pinnedDup = evaluateDuplicateIssue({
      issue: { number: 211, state: 'open', labels: [{ name: 'duplicate' }] },
      canonicalNumbers: [99],
      canonicalIssuesByNum: new Map([[99, { number: 99, state: 'closed', state_reason: 'completed' }]]),
      timelineEvents: [
        { event: 'marked_as_duplicate', duplicate: { number: 99 }, created_at: daysAgo(10) },
        { event: 'pinned', created_at: daysAgo(2) },
      ],
    })
    assert.equal(pinnedDup.action, 'skip')
    assert.equal(pinnedDup.reason, 'pinned-issue')

    // Branch name issue extraction: matches documented patterns, ignores versions & timestamps
    assert.deepEqual([...extractIssueNumbersFromBranchName('fix/123-timeout')], [123])
    assert.deepEqual([...extractIssueNumbersFromBranchName('feat/1446-group-diffs')], [1446])
    assert.deepEqual([...extractIssueNumbersFromBranchName('fix/s21-3965-report-back')], [3965])
    assert.deepEqual([...extractIssueNumbersFromBranchName('fix/hot-789-crash')], [789])
    assert.deepEqual([...extractIssueNumbersFromBranchName('chore/2321-ci-green')], [2321])
    assert.deepEqual([...extractIssueNumbersFromBranchName('fix/issue-321-check')], [321])
    assert.deepEqual([...extractIssueNumbersFromBranchName('fix/42')], [42])
    assert.deepEqual([...extractIssueNumbersFromBranchName('hotfix/0.4.2-mail-toggle')], [])
    assert.deepEqual([...extractIssueNumbersFromBranchName('chore/release-0.4.14')], [])
    assert.deepEqual([...extractIssueNumbersFromBranchName('devin/1796546226-android-attach')], [])
    assert.deepEqual([...extractIssueNumbersFromBranchName('perf/1350k-budget')], [])
    assert.deepEqual([...extractIssueNumbersFromBranchName('fix/node22-win-ci')], [])

    // Branch-only PR reference (no #N or URL in title/body) protects BOTH needs-info and duplicate
    const branchOnlyRefs = collectOpenPrReferencedIssues([
      {
        number: 950,
        title: 'Retry delivery on transient error',
        head: { ref: 'fix/123-timeout' },
        body: 'No hash reference or URL here.',
      },
      {
        number: 951,
        title: 'Group diff UI',
        head: { ref: 'feat/124-group-diffs' },
        body: '',
      },
    ], 'Fei-Craft/DS-Bot')
    assert.equal(branchOnlyRefs.has(123), true)
    assert.equal(branchOnlyRefs.has(124), true)

    const needsInfoProtectedByBranch = evaluateNeedsInfoIssue({
      issue: {
        number: 123,
        state: 'open',
        user: { login: 'reporter' },
        created_at: daysAgo(30),
        labels: [{ name: 'needs-info' }],
      },
      events: [{ event: 'labeled', label: { name: 'needs-info' }, created_at: daysAgo(25) }],
      comments: [{
        created_at: daysAgo(10),
        user: { login: 'github-actions[bot]' },
        author_association: 'NONE',
        body: `${STALE_MARKER}\nreminder`,
      }],
      openPrReferencedIssues: branchOnlyRefs,
      now: NOW,
    })
    assert.equal(needsInfoProtectedByBranch.action, 'skip')
    assert.equal(needsInfoProtectedByBranch.reason, 'has-open-pr')

    const dupProtectedByBranch = evaluateDuplicateIssue({
      issue: { number: 124, state: 'open', labels: [{ name: 'duplicate' }] },
      canonicalNumbers: [99],
      canonicalIssuesByNum: new Map([[99, { number: 99, state: 'closed', state_reason: 'completed' }]]),
      openPrReferencedIssues: branchOnlyRefs,
    })
    assert.equal(dupProtectedByBranch.action, 'skip')
    assert.equal(dupProtectedByBranch.reason, 'has-open-pr')
  })

  it('protects P0, maintainer, needs-decision, upstream, and open-PR (both #N and full URL) issues', () => {
    for (const label of ['P0', 'release-blocker', 'maintainer', 'needs-decision', 'upstream', 'do-not-close']) {
      const verdict = evaluateNeedsInfoIssue({
        issue: {
          number: 200,
          state: 'open',
          user: { login: 'reporter' },
          created_at: daysAgo(30),
          labels: [{ name: 'needs-info' }, { name: label }],
        },
        events: [{ event: 'labeled', label: { name: 'needs-info' }, created_at: daysAgo(30) }],
        now: NOW,
      })
      assert.equal(verdict.action, 'skip', `${label} must be protected`)
    }

    const refs = collectOpenPrReferencedIssues([
      { number: 900, title: 'fix', body: 'Addresses https://github.com/Fei-Craft/DS-Bot/issues/201' },
    ], 'Fei-Craft/DS-Bot')
    const withPr = evaluateNeedsInfoIssue({
      issue: {
        number: 201,
        state: 'open',
        user: { login: 'reporter' },
        created_at: daysAgo(30),
        labels: [{ name: 'needs-info' }, { name: 'P2' }],
      },
      events: [{ event: 'labeled', label: { name: 'needs-info' }, created_at: daysAgo(30) }],
      openPrReferencedIssues: refs,
      now: NOW,
    })
    assert.equal(withPr.action, 'skip')
    assert.equal(withPr.reason, 'has-open-pr')
  })

  it('extracts duplicate canonical refs only from timeline (honoring unmarks) or maintainer comments without negation/questions', () => {
    const dupIssue = {
      number: 3923,
      state: 'open',
      body: 'Duplicate of #2647', // untrusted body must be ignored
      labels: [{ name: 'bug' }, { name: 'duplicate' }],
    }

    // External commenter cannot hijack duplicate closing
    assert.deepEqual(
      extractCanonicalIssueNumbers({
        issue: dupIssue,
        comments: [{ author_association: 'NONE', body: 'Duplicate of #1' }],
      }),
      [],
    )

    // Maintainer negation, question, quote, and code block must NOT match
    assert.deepEqual(
      extractCanonicalIssueNumbers({
        issue: dupIssue,
        comments: [{
          author_association: 'OWNER',
          body: [
            'Not a duplicate of #100',
            'Is this a duplicate of #101?',
            '这不是 duplicate of #102，原单 #103 根因不同',
            '> Duplicate of #104',
            '`Duplicate of #105`',
          ].join('\n'),
        }],
      }),
      [],
    )

    // Timeline marked then unmarked (both targeted and targetless GitHub REST shape) must NOT close
    assert.deepEqual(
      extractCanonicalIssueNumbers({
        issue: dupIssue,
        timelineEvents: [
          { event: 'marked_as_duplicate', duplicate: { number: 2647 }, created_at: daysAgo(10) },
          { event: 'unmarked_as_duplicate', duplicate: { number: 2647 }, created_at: daysAgo(5) },
        ],
        comments: [
          { author_association: 'OWNER', body: 'Duplicate of #2647', created_at: daysAgo(10) },
        ],
      }),
      [],
    )
    assert.deepEqual(
      extractCanonicalIssueNumbers({
        issue: dupIssue,
        timelineEvents: [
          { event: 'marked_as_duplicate', duplicate: { number: 2647 }, created_at: daysAgo(10) },
          { event: 'unmarked_as_duplicate', created_at: daysAgo(5) },
        ],
        comments: [
          { author_association: 'OWNER', body: 'Duplicate of #2647', created_at: daysAgo(10) },
        ],
      }),
      [],
    )

    // A NEW maintainer comment posted AFTER an explicit undo IS accepted
    assert.deepEqual(
      extractCanonicalIssueNumbers({
        issue: dupIssue,
        timelineEvents: [
          { event: 'marked_as_duplicate', duplicate: { number: 2647 }, created_at: daysAgo(10) },
          { event: 'unmarked_as_duplicate', created_at: daysAgo(5) },
        ],
        comments: [
          { author_association: 'OWNER', body: 'Duplicate of #2647', created_at: daysAgo(10) },
          { author_association: 'OWNER', body: 'Actually duplicate of #2700', created_at: daysAgo(2) },
        ],
      }),
      [2700],
    )

    // Reopened duplicate issue invalidates all prior marks & comments (prevents infinite re-close loop),
    // including when reopened lacks a parseable timestamp (fail closed).
    assert.deepEqual(
      extractCanonicalIssueNumbers({
        issue: dupIssue,
        timelineEvents: [
          { event: 'marked_as_duplicate', duplicate: { number: 2647 }, created_at: daysAgo(10) },
          { event: 'reopened', created_at: daysAgo(2) },
        ],
        comments: [
          { author_association: 'OWNER', body: 'Duplicate of #2647', created_at: daysAgo(10) },
        ],
      }),
      [],
    )
    assert.deepEqual(
      extractCanonicalIssueNumbers({
        issue: dupIssue,
        timelineEvents: [
          { event: 'marked_as_duplicate', duplicate: { number: 2647 }, created_at: daysAgo(10) },
          { event: 'reopened' },
        ],
        comments: [
          { author_association: 'OWNER', body: 'Duplicate of #2647', created_at: daysAgo(1) },
        ],
      }),
      [],
    )

    // Composite marked_as_duplicate payload carrying both duplicate and canonical prioritizes canonical
    // and never reverses direction when viewed on the canonical issue itself
    assert.deepEqual(
      extractCanonicalIssueNumbers({
        issue: dupIssue,
        timelineEvents: [
          { event: 'marked_as_duplicate', duplicate: { number: 3923 }, canonical: { number: 2647 }, created_at: daysAgo(2) },
        ],
      }),
      [2647],
    )
    assert.deepEqual(
      extractCanonicalIssueNumbers({
        issue: { number: 2647, state: 'open', labels: [{ name: 'duplicate' }] },
        timelineEvents: [
          { event: 'marked_as_duplicate', duplicate: { number: 3923 }, canonical: { number: 2647 }, created_at: daysAgo(2) },
        ],
      }),
      [],
    )

    // Maintainer explicit duplicate comment matches cleanly
    const canonicals = extractCanonicalIssueNumbers({
      issue: dupIssue,
      comments: [{ author_association: 'OWNER', body: 'Duplicate of #2647' }],
    })
    assert.deepEqual(canonicals, [2647])

    // Canonical closed as completed, no open PR -> close
    assert.equal(
      evaluateDuplicateIssue({
        issue: dupIssue,
        canonicalNumbers: canonicals,
        canonicalIssuesByNum: new Map([[2647, { number: 2647, state: 'closed', state_reason: 'completed' }]]),
        openPrReferencedIssues: new Set(),
      }).action,
      'close',
    )

    // Open PR references duplicate -> skip
    assert.equal(
      evaluateDuplicateIssue({
        issue: dupIssue,
        canonicalNumbers: canonicals,
        canonicalIssuesByNum: new Map([[2647, { number: 2647, state: 'closed', state_reason: 'completed' }]]),
        openPrReferencedIssues: collectOpenPrReferencedIssues([{ number: 3938, title: 'fix #3923', body: 'Fixes #3923' }]),
      }).reason,
      'has-open-pr',
    )
  })

  it('enforces same-origin, max-page, and valid-JSON array guards in paginate() and fails closed on unreadable 200 responses', async () => {
    await assert.rejects(
      () => paginate('https://api.github.com/repos/Fei-Craft/DS-Bot/issues', {
        fetchImpl: async () => jsonResp([], 200, { link: '<https://attacker.example/steal>; rel="next"' }),
      }),
      /cross-origin/u,
    )

    await assert.rejects(
      () => paginate('https://api.github.com/repos/Fei-Craft/DS-Bot/issues?page=1', {
        fetchImpl: async (url) => jsonResp([], 200, { link: `<${url}>; rel="next"` }),
      }),
      /Pagination limit/u,
    )

    // HTTP 200 with malformed HTML body must throw rather than silently returning an empty page
    await assert.rejects(
      () => paginate('https://api.github.com/repos/Fei-Craft/DS-Bot/pulls?state=open', {
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          headers: { get: () => '' },
          text: async () => '<html>Maintenance</html>',
        }),
      }),
      /Invalid JSON from GitHub API/u,
    )

    // HTTP 200 with non-array JSON (or empty body) must throw rather than silently dropping items
    await assert.rejects(
      () => paginate('https://api.github.com/repos/Fei-Craft/DS-Bot/pulls?state=open', {
        fetchImpl: async () => jsonResp({ message: 'unexpected object' }, 200),
      }),
      /Expected array from GitHub API/u,
    )
    await assert.rejects(
      () => paginate('https://api.github.com/repos/Fei-Craft/DS-Bot/pulls?state=open', {
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          headers: { get: () => '' },
          text: async () => '',
        }),
      }),
      /Expected array from GitHub API/u,
    )

    // End-to-end: malformed 200 on open PRs aborts runIssueHousekeeping with zero writes
    const writes = []
    await assert.rejects(
      () => runIssueHousekeeping({
        repo: 'Fei-Craft/DS-Bot',
        token: 'fake',
        dryRun: false,
        now: NOW,
        fetchImpl: async (url, init = {}) => {
          if ((init.method || 'GET') !== 'GET') writes.push({ url, method: init.method })
          if (url.includes('/pulls?state=open')) {
            return { ok: true, status: 200, headers: { get: () => '' }, text: async () => '<html>200 Bad HTML</html>' }
          }
          return jsonResp([])
        },
      }),
      /Invalid JSON from GitHub API/u,
    )
    assert.equal(writes.length, 0)
  })

  it('closes duplicate before needs-info so dual-labeled issues are never double-acted, and respects dryRun/maxActions', async () => {
    const writes = []
    const dualIssue = {
      number: 10,
      state: 'open',
      user: { login: 'reporter' },
      created_at: daysAgo(20),
      labels: [{ name: 'needs-info' }, { name: 'duplicate' }, { name: 'P2' }],
    }
    const staleOnly = {
      number: 11,
      state: 'open',
      user: { login: 'reporter2' },
      created_at: daysAgo(20),
      labels: [{ name: 'needs-info' }, { name: 'P2' }],
    }
    const fetchImpl = async (url, init = {}) => {
      const method = init.method || 'GET'
      if (url.endsWith('/graphql')) {
        return jsonResp({
          data: {
            repository: {
              issue: {
                closedByPullRequestsReferences: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
              },
            },
          },
        })
      }
      if (method !== 'GET') writes.push({ method, url })
      if (url.includes('/pulls?state=open')) return jsonResp([])
      if (url.includes('labels=duplicate')) return jsonResp([dualIssue])
      if (url.includes('labels=needs-info')) return jsonResp([dualIssue, staleOnly])
      if (url.includes('/issues/10/timeline')) return jsonResp([{ event: 'marked_as_duplicate', duplicate: { number: 99 } }])
      if (url.includes('/issues/99')) return jsonResp({ number: 99, state: 'closed', state_reason: 'completed' })
      if (url.includes('/events')) return jsonResp([{ event: 'labeled', label: { name: 'needs-info' }, created_at: daysAgo(10) }])
      if (url.includes('/comments')) return jsonResp([])
      return jsonResp({})
    }

    const res = await runIssueHousekeeping({
      repo: 'Fei-Craft/DS-Bot',
      token: 'fake',
      dryRun: true,
      maxActions: 1,
      now: NOW,
      fetchImpl,
    })

    assert.equal(writes.length, 0, 'dryRun must perform zero writes')
    assert.equal(res.actions.length, 1)
    assert.equal(res.actions[0].kind, 'duplicate')
    assert.equal(res.actions[0].issue, 10)
    assert.ok(res.skipped.some((s) => s.issue === 10 && s.reason === 'already-closed-as-duplicate'))
    assert.ok(res.skipped.some((s) => s.issue === 11 && s.reason === 'max-actions-reached'))
  })

  it('executes POST comment + PATCH not_planned when dryRun=false and skips 410 Gone canonical issues', async () => {
    const writes = []
    const dupCompleted = { number: 30, state: 'open', labels: [{ name: 'duplicate' }] }
    const dupGone = { number: 31, state: 'open', labels: [{ name: 'duplicate' }] }
    const fetchImpl = async (url, init = {}) => {
      const method = init.method || 'GET'
      if (url.endsWith('/graphql')) {
        return jsonResp({
          data: {
            repository: {
              issue: {
                closedByPullRequestsReferences: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
              },
            },
          },
        })
      }
      if (method !== 'GET') writes.push({ method, url, body: init.body ? JSON.parse(init.body) : null })
      if (url.includes('/pulls?state=open')) return jsonResp([])
      if (url.includes('labels=duplicate')) return jsonResp([dupCompleted, dupGone])
      if (url.includes('labels=needs-info')) return jsonResp([])
      if (url.includes('/issues/30/timeline')) return jsonResp([{ event: 'marked_as_duplicate', duplicate: { number: 300 }, created_at: daysAgo(2) }])
      if (url.includes('/issues/31/timeline')) return jsonResp([{ event: 'marked_as_duplicate', duplicate: { number: 301 }, created_at: daysAgo(2) }])
      if (url.includes('/issues/300')) return jsonResp({ number: 300, state: 'closed', state_reason: 'completed' })
      if (url.includes('/issues/301')) return { ok: false, status: 410, headers: { get: () => '' }, text: async () => '<html>Gone</html>' }
      if (method === 'GET' && url.endsWith('/issues/30')) return jsonResp(dupCompleted)
      if (url.includes('/comments')) return jsonResp([])
      return jsonResp({})
    }

    const res = await runIssueHousekeeping({
      repo: 'Fei-Craft/DS-Bot',
      token: 'fake',
      dryRun: false,
      maxActions: 5,
      now: NOW,
      fetchImpl,
    })

    assert.equal(res.actions.length, 1)
    assert.equal(res.actions[0].issue, 30)
    assert.ok(res.skipped.some((s) => s.issue === 31 && s.reason === 'canonical-unresolved:#301'))
    assert.ok(writes.some((w) => w.method === 'POST' && w.url.endsWith('/issues/30/comments')))
    const patch = writes.find((w) => w.method === 'PATCH' && w.url.endsWith('/issues/30'))
    assert.deepEqual(patch?.body, { state: 'closed', state_reason: 'not_planned' })
  })

  it('rejects empty or invalid CLI numeric arguments fail-closed', async () => {
    const { spawnSync } = await import('node:child_process')
    const { fileURLToPath } = await import('node:url')
    const scriptPath = fileURLToPath(new URL('../../scripts/issue-housekeeping.mjs', import.meta.url))
    for (const badArgs of [['--max-actions', ''], ['--max-actions', '-1'], ['--warn-days', '0'], ['--close-days', 'abc']]) {
      const res = spawnSync(process.execPath, [scriptPath, ...badArgs], { encoding: 'utf8' })
      assert.notEqual(res.status, 0, `${badArgs.join(' ')} must fail closed`)
    }
  })

  it('end-to-end runIssueHousekeeping protects GitHub-pinned issues via events/timeline even without a pinned label', async () => {
    const writes = []
    const pinnedDup = { number: 40, state: 'open', labels: [{ name: 'duplicate' }] }
    const pinnedNeedsInfo = { number: 41, state: 'open', user: { login: 'rep' }, labels: [{ name: 'needs-info' }] }
    const fetchImpl = async (url, init = {}) => {
      if ((init.method || 'GET') !== 'GET') writes.push({ url, method: init.method })
      if (url.includes('/pulls?state=open')) return jsonResp([])
      if (url.includes('labels=duplicate')) return jsonResp([pinnedDup])
      if (url.includes('labels=needs-info')) return jsonResp([pinnedNeedsInfo])
      if (url.includes('/issues/40/timeline')) {
        return jsonResp([
          { event: 'marked_as_duplicate', duplicate: { number: 400 }, created_at: daysAgo(5) },
          { event: 'pinned', created_at: daysAgo(2) },
        ])
      }
      if (url.includes('/issues/400')) return jsonResp({ number: 400, state: 'closed', state_reason: 'completed' })
      if (url.includes('/issues/41/events')) {
        return jsonResp([
          { event: 'labeled', label: { name: 'needs-info' }, created_at: daysAgo(20) },
          { event: 'pinned', created_at: daysAgo(1) },
        ])
      }
      if (url.includes('/comments')) return jsonResp([])
      return jsonResp({})
    }

    const res = await runIssueHousekeeping({
      repo: 'Fei-Craft/DS-Bot',
      token: 'fake',
      dryRun: false,
      now: NOW,
      fetchImpl,
    })

    assert.equal(writes.length, 0)
    assert.equal(res.actions.length, 0)
    assert.ok(res.skipped.some((s) => s.kind === 'duplicate' && s.issue === 40 && s.reason === 'pinned-issue'))
    assert.ok(res.skipped.some((s) => s.kind === 'needs-info' && s.issue === 41 && s.reason === 'pinned-issue'))
  })

  it('protects issues linked to open PRs via GitHub Development sidebar (GraphQL pagination) and fails closed on incomplete/error queries (P1-3)', async () => {
    // 1. Multi-page closedByPullRequestsReferences finds open PR on page 2
    let refPageCalls = 0
    const pagedRef = await fetchIssueNativeLinkedOpenPrs({
      repo: 'Fei-Craft/DS-Bot',
      issueNumber: 500,
      token: 'fake',
      fetchImpl: async (url, init = {}) => {
        const { variables } = JSON.parse(init.body)
        refPageCalls += 1
        if (!variables.after) {
          return jsonResp({
            data: {
              repository: {
                issue: {
                  closedByPullRequestsReferences: {
                    pageInfo: { hasNextPage: true, endCursor: 'r-p2' },
                    nodes: [{ number: 1001, state: 'CLOSED', repository: { nameWithOwner: 'Fei-Craft/DS-Bot' } }],
                  },
                  timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                },
              },
            },
          })
        }
        return jsonResp({
          data: {
            repository: {
              issue: {
                closedByPullRequestsReferences: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [{ number: 1002, state: 'OPEN', repository: { nameWithOwner: 'Fei-Craft/DS-Bot' } }],
                },
              },
            },
          },
        })
      },
    })
    assert.equal(refPageCalls, 2)
    assert.equal(pagedRef.complete, true)
    assert.equal(pagedRef.hasOpenLinkedPr, true)
    assert.deepEqual(pagedRef.openPrNumbers, [1002])

    // 2. ConnectedEvent followed by DisconnectedEvent on page 2 -> no longer open-linked
    const disconnectedCheck = await fetchIssueNativeLinkedOpenPrs({
      repo: 'Fei-Craft/DS-Bot',
      issueNumber: 501,
      token: 'fake',
      fetchImpl: async (url, init = {}) => {
        const { variables } = JSON.parse(init.body)
        if (!variables.after) {
          return jsonResp({
            data: {
              repository: {
                issue: {
                  closedByPullRequestsReferences: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                  timelineItems: {
                    pageInfo: { hasNextPage: true, endCursor: 'tl-p2' },
                    nodes: [{
                      __typename: 'ConnectedEvent',
                      createdAt: daysAgo(5),
                      subject: { __typename: 'PullRequest', number: 1003, state: 'OPEN', repository: { nameWithOwner: 'Fei-Craft/DS-Bot' } },
                    }],
                  },
                },
              },
            },
          })
        }
        return jsonResp({
          data: {
            repository: {
              issue: {
                timelineItems: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [{
                    __typename: 'DisconnectedEvent',
                    createdAt: daysAgo(2),
                    subject: { __typename: 'PullRequest', number: 1003, state: 'OPEN', repository: { nameWithOwner: 'Fei-Craft/DS-Bot' } },
                  }],
                },
              },
            },
          },
        })
      },
    })
    assert.equal(disconnectedCheck.complete, true)
    assert.equal(disconnectedCheck.hasOpenLinkedPr, false)

    // 3. Incomplete pagination (hasNextPage without cursor, maxPages cap, GraphQL errors, redacted null node) all fail closed
    for (const badResponse of [
      () => jsonResp({ errors: [{ message: 'Rate limit exceeded' }] }),
      () => jsonResp({
        data: {
          repository: {
            issue: {
              closedByPullRequestsReferences: { pageInfo: { hasNextPage: true, endCursor: null }, nodes: [] },
              timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
            },
          },
        },
      }),
      () => jsonResp({
        data: {
          repository: {
            issue: {
              closedByPullRequestsReferences: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [null] },
              timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
            },
          },
        },
      }),
      () => jsonResp({
        data: {
          repository: {
            issue: {
              closedByPullRequestsReferences: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
              timelineItems: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [{ __typename: 'ConnectedEvent', createdAt: daysAgo(1), subject: null }],
              },
            },
          },
        },
      }),
    ]) {
      const incomplete = await fetchIssueNativeLinkedOpenPrs({
        repo: 'Fei-Craft/DS-Bot',
        issueNumber: 502,
        token: 'fake',
        fetchImpl: async () => badResponse(),
      })
      assert.equal(incomplete.complete, false)
      assert.equal(incomplete.reason, 'linked-pr-check-incomplete')
    }

    // 4. End-to-end runIssueHousekeeping: PR with NO #N/URL/branch ref (Development sidebar only)
    //    blocks duplicate close (#60) and needs-info close (#61), while incomplete GraphQL skips (#62) with 0 writes.
    const writes = []
    const dupSidebar = { number: 60, state: 'open', labels: [{ name: 'duplicate' }] }
    const needsInfoSidebar = { number: 61, state: 'open', user: { login: 'rep' }, labels: [{ name: 'needs-info' }] }
    const needsInfoIncomplete = { number: 62, state: 'open', user: { login: 'rep2' }, labels: [{ name: 'needs-info' }] }
    const fetchImpl = async (url, init = {}) => {
      const method = init.method || 'GET'
      if (url.endsWith('/graphql')) {
        const { variables } = JSON.parse(init.body)
        if (variables.number === 60) {
          return jsonResp({
            data: {
              repository: {
                issue: {
                  closedByPullRequestsReferences: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [{ number: 7001, state: 'OPEN', repository: { nameWithOwner: 'Fei-Craft/DS-Bot' } }],
                  },
                  timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                },
              },
            },
          })
        }
        if (variables.number === 61) {
          return jsonResp({
            data: {
              repository: {
                issue: {
                  closedByPullRequestsReferences: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                  timelineItems: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [{
                      __typename: 'ConnectedEvent',
                      createdAt: daysAgo(1),
                      subject: { __typename: 'PullRequest', number: 7002, state: 'OPEN', repository: { nameWithOwner: 'Fei-Craft/DS-Bot' } },
                    }],
                  },
                },
              },
            },
          })
        }
        // Issue #62: simulate GraphQL 500 error -> fail closed
        return { ok: false, status: 500, headers: { get: () => '' }, text: async () => 'Server Error' }
      }
      if (method !== 'GET') writes.push({ method, url })
      if (url.includes('/pulls?state=open')) {
        // Open PR has zero textual mention of #60 or #61
        return jsonResp([{ number: 7001, title: 'Fix timeout', head: { ref: 'fix/timeout' }, body: 'No issue number here' }])
      }
      if (url.includes('labels=duplicate')) return jsonResp([dupSidebar])
      if (url.includes('labels=needs-info')) return jsonResp([needsInfoSidebar, needsInfoIncomplete])
      if (url.includes('/issues/60/timeline')) return jsonResp([{ event: 'marked_as_duplicate', canonical: { number: 600 }, created_at: daysAgo(5) }])
      if (url.includes('/issues/600')) return jsonResp({ number: 600, state: 'closed', state_reason: 'completed' })
      if (url.includes('/events')) return jsonResp([{ event: 'labeled', label: { name: 'needs-info' }, created_at: daysAgo(20) }])
      if (url.includes('/issues/61/comments') || url.includes('/issues/62/comments')) {
        return jsonResp([{
          created_at: daysAgo(10),
          user: { login: 'github-actions[bot]' },
          author_association: 'NONE',
          body: `${STALE_MARKER}\nreminder`,
        }])
      }
      if (url.includes('/comments')) return jsonResp([])
      return jsonResp({})
    }

    const res = await runIssueHousekeeping({
      repo: 'Fei-Craft/DS-Bot',
      token: 'fake',
      dryRun: false,
      now: NOW,
      fetchImpl,
    })

    assert.equal(writes.length, 0)
    assert.equal(res.actions.length, 0)
    assert.ok(res.skipped.some((s) => s.kind === 'duplicate' && s.issue === 60 && s.reason === 'has-open-linked-pr'))
    assert.ok(res.skipped.some((s) => s.kind === 'needs-info' && s.issue === 61 && s.reason === 'has-open-linked-pr'))
    assert.ok(res.skipped.some((s) => s.kind === 'needs-info' && s.issue === 62 && s.reason === 'linked-pr-check-incomplete'))
  })

  it('invalidates prior duplicate targets when a maintainer later retracts or points to a conflicting target, and skips ambiguous evidence (P2-2)', () => {
    const dupIssue = { number: 800, state: 'open', labels: [{ name: 'duplicate' }] }

    // 1. Maintainer posts `Duplicate of #99`, then later `Not a duplicate of #99` -> invalidated
    assert.deepEqual(
      extractCanonicalIssueNumbers({
        issue: dupIssue,
        comments: [
          { author_association: 'OWNER', body: 'Duplicate of #99', created_at: daysAgo(5) },
          { author_association: 'MEMBER', body: 'Not a duplicate of #99', created_at: daysAgo(2) },
        ],
      }),
      [],
    )

    // 2. Maintainer posts targetless retraction (`Not a duplicate` / `这不是重复单`) -> invalidates prior target
    assert.deepEqual(
      extractCanonicalIssueNumbers({
        issue: dupIssue,
        comments: [
          { author_association: 'OWNER', body: 'Duplicate of #99', created_at: daysAgo(5) },
          { author_association: 'OWNER', body: 'Actually this is not a duplicate after checking logs.', created_at: daysAgo(1) },
        ],
      }),
      [],
    )
    assert.deepEqual(
      extractCanonicalIssueNumbers({
        issue: dupIssue,
        comments: [
          { author_association: 'OWNER', body: '重复单 #99', created_at: daysAgo(5) },
          { author_association: 'COLLABORATOR', body: '复核后确认这不是重复单，根因不同。', created_at: daysAgo(1) },
        ],
      }),
      [],
    )

    // 3. Timeline `marked_as_duplicate` #99 invalidated by later maintainer retraction comment
    assert.deepEqual(
      extractCanonicalIssueNumbers({
        issue: dupIssue,
        timelineEvents: [
          { event: 'marked_as_duplicate', canonical: { number: 99 }, created_at: daysAgo(5) },
        ],
        comments: [
          { author_association: 'OWNER', body: 'Not a duplicate of #99, keeping separate.', created_at: daysAgo(2) },
        ],
      }),
      [],
    )

    // 4. Conflicting targets across comments without explicit retraction -> ambiguous -> skip
    assert.deepEqual(
      extractCanonicalIssueNumbers({
        issue: dupIssue,
        comments: [
          { author_association: 'OWNER', body: 'Duplicate of #99', created_at: daysAgo(5) },
          { author_association: 'MEMBER', body: 'Duplicate of #100', created_at: daysAgo(2) },
        ],
      }),
      [],
    )

    // 5. Conflicting targets in a single comment or between timeline mark and maintainer comment -> skip
    assert.deepEqual(
      extractCanonicalIssueNumbers({
        issue: dupIssue,
        comments: [
          { author_association: 'OWNER', body: 'Duplicate of #99 and duplicate of #100', created_at: daysAgo(2) },
        ],
      }),
      [],
    )
    assert.deepEqual(
      extractCanonicalIssueNumbers({
        issue: dupIssue,
        timelineEvents: [
          { event: 'marked_as_duplicate', canonical: { number: 99 }, created_at: daysAgo(5) },
        ],
        comments: [
          { author_association: 'OWNER', body: 'Duplicate of #100', created_at: daysAgo(2) },
        ],
      }),
      [],
    )

    // 6. Explicit targeted retraction followed by replacement target -> replacement is unambiguous
    assert.deepEqual(
      extractCanonicalIssueNumbers({
        issue: dupIssue,
        comments: [
          { author_association: 'OWNER', body: 'Duplicate of #99', created_at: daysAgo(5) },
          { author_association: 'OWNER', body: 'Not a duplicate of #99, actually duplicate of #100.', created_at: daysAgo(2) },
        ],
      }),
      [100],
    )

    // 7. Re-confirmation after retraction works cleanly
    assert.deepEqual(
      extractCanonicalIssueNumbers({
        issue: dupIssue,
        comments: [
          { author_association: 'OWNER', body: 'Duplicate of #99', created_at: daysAgo(6) },
          { author_association: 'OWNER', body: 'Not a duplicate of #99', created_at: daysAgo(4) },
          { author_association: 'OWNER', body: 'Confirmed again: duplicate of #99', created_at: daysAgo(1) },
        ],
      }),
      [99],
    )

    // 8. Code blocks (4-space indented, 4-backtick fence, unclosed fence) inside maintainer comments are ignored
    assert.deepEqual(
      extractCanonicalIssueNumbers({
        issue: dupIssue,
        comments: [{
          author_association: 'OWNER',
          body: [
            '    Duplicate of #901',
            '````md',
            '```',
            'Duplicate of #902',
            '```',
            '````',
            '```md',
            'Duplicate of #903',
          ].join('\n'),
          created_at: daysAgo(1),
        }],
      }),
      [],
    )

    // 9. Unrelated targeted retraction (#999) never clears a real #99 vs #100 conflict (P1-3)
    assert.deepEqual(
      extractCanonicalIssueNumbers({
        issue: dupIssue,
        comments: [
          { author_association: 'OWNER', body: 'Duplicate of #99', created_at: daysAgo(6) },
          { author_association: 'OWNER', body: 'Duplicate of #100', created_at: daysAgo(5) },
          { author_association: 'OWNER', body: 'Not a duplicate of #999', created_at: daysAgo(4) },
          { author_association: 'OWNER', body: 'Duplicate of #100', created_at: daysAgo(3) },
        ],
      }),
      [],
    )
    assert.deepEqual(
      extractCanonicalIssueNumbers({
        issue: dupIssue,
        timelineEvents: [
          { event: 'marked_as_duplicate', canonical: { number: 99 }, created_at: daysAgo(6) },
          { event: 'unmarked_as_duplicate', canonical: { number: 999 }, created_at: daysAgo(4) },
        ],
        comments: [
          { author_association: 'OWNER', body: 'Duplicate of #100', created_at: daysAgo(5) },
          { author_association: 'OWNER', body: 'Duplicate of #100', created_at: daysAgo(3) },
        ],
      }),
      [],
    )
    // Retracting one side of the conflict resolves it to the remaining target; a targetless
    // retraction clears every target.
    assert.deepEqual(
      extractCanonicalIssueNumbers({
        issue: dupIssue,
        comments: [
          { author_association: 'OWNER', body: 'Duplicate of #99', created_at: daysAgo(6) },
          { author_association: 'OWNER', body: 'Duplicate of #100', created_at: daysAgo(5) },
          { author_association: 'OWNER', body: 'Not a duplicate of #999', created_at: daysAgo(4) },
          { author_association: 'OWNER', body: 'Not a duplicate of #99', created_at: daysAgo(3) },
        ],
      }),
      [100],
    )
    assert.deepEqual(
      extractCanonicalIssueNumbers({
        issue: dupIssue,
        comments: [
          { author_association: 'OWNER', body: 'Duplicate of #99 and duplicate of #100', created_at: daysAgo(6) },
          { author_association: 'OWNER', body: 'Not a duplicate', created_at: daysAgo(4) },
          { author_association: 'OWNER', body: 'Duplicate of #100', created_at: daysAgo(3) },
        ],
      }),
      [100],
    )
  })

  it('carries negation through nor / neither...nor / or continuations and skips ambiguous post-negation claims (P1-4)', () => {
    const dupIssue = { number: 810, state: 'open', labels: [{ name: 'duplicate' }] }
    const canon = (...bodies) => extractCanonicalIssueNumbers({
      issue: dupIssue,
      comments: bodies.map((body, idx) => ({ author_association: 'OWNER', body, created_at: daysAgo(10 - idx) })),
    })

    assert.deepEqual(canon('Not a duplicate of #99, nor a duplicate of #100.'), [])
    // The `nor` clause retracts an earlier #100 claim instead of re-asserting it.
    assert.deepEqual(canon('Duplicate of #100', 'Not a duplicate of #99, nor a duplicate of #100.'), [])
    assert.deepEqual(canon('Duplicate of #100', 'Neither a duplicate of #99, nor of #100.'), [])
    assert.deepEqual(canon('Duplicate of #100', 'Neither a duplicate of #99 nor #100'), [])
    assert.deepEqual(canon('Duplicate of #100', 'Not a duplicate of #99, or a duplicate of #100.'), [])
    assert.deepEqual(canon('Not a duplicate of #99, or of #100'), [])
    // Positive phrasing right after a negation without an explicit correction is ambiguous: skipped.
    assert.deepEqual(canon('Not a duplicate of #99, a duplicate of #100.'), [])
    assert.deepEqual(canon('Not a duplicate of #99, and a duplicate of #100.'), [])
    // Explicit corrections still assert the replacement target.
    assert.deepEqual(canon('Not a duplicate of #99, actually duplicate of #100.'), [100])
    assert.deepEqual(canon('Not a duplicate of #99, but a duplicate of #100.'), [100])
    assert.deepEqual(canon('不是 #99 的重复单，实际重复单 #100'), [100])
    // Negation state never leaks onto the next line.
    assert.deepEqual(canon('Not a duplicate of #99.\nDuplicate of #100'), [100])
  })

  it('splits each maintainer comment into claim and retraction atoms so same-second retractions always win (P2-2)', () => {
    const dupIssue = { number: 820, state: 'open', labels: [{ name: 'duplicate' }] }
    const sameSecond = daysAgo(2)
    const comment = (body) => ({ author_association: 'OWNER', body, created_at: sameSecond })
    const mixedA = comment('Duplicate of #100. Not a duplicate of #300.')
    const mixedC = comment('Duplicate of #300. Not a duplicate of #100.')
    // Each target is claimed by one comment and retracted by the other in the same second:
    // retraction wins for both, regardless of comment order.
    assert.deepEqual(extractCanonicalIssueNumbers({ issue: dupIssue, comments: [mixedA, mixedC] }), [])
    assert.deepEqual(extractCanonicalIssueNumbers({ issue: dupIssue, comments: [mixedC, mixedA] }), [])

    // A same-second pure claim can never resurrect a target retracted by a mixed comment.
    const mixedB = comment('Duplicate of #200. Not a duplicate of #100.')
    const pureClaim = comment('Duplicate of #100')
    assert.deepEqual(extractCanonicalIssueNumbers({ issue: dupIssue, comments: [mixedB, pureClaim] }), [200])
    assert.deepEqual(extractCanonicalIssueNumbers({ issue: dupIssue, comments: [pureClaim, mixedB] }), [200])

    // Same-second timeline mark vs mixed comment retraction: retraction wins.
    assert.deepEqual(
      extractCanonicalIssueNumbers({
        issue: dupIssue,
        timelineEvents: [{ event: 'marked_as_duplicate', canonical: { number: 100 }, created_at: sameSecond }],
        comments: [mixedB],
      }),
      [200],
    )
    // Dateless mixed comment among dated items: its retraction lands last, its claim first.
    assert.deepEqual(
      extractCanonicalIssueNumbers({
        issue: dupIssue,
        comments: [
          { author_association: 'OWNER', body: 'Duplicate of #300. Not a duplicate of #100.' },
          comment('Duplicate of #100'),
        ],
      }),
      [300],
    )
  })

  it('re-reads issue state, labels, comments, events, and canonical issues right before every write (P1-5)', async () => {
    const graphqlEmpty = () => jsonResp({
      data: {
        repository: {
          issue: {
            closedByPullRequestsReferences: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
            timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          },
        },
      },
    })
    const warning = { created_at: daysAgo(10), user: { login: 'github-actions[bot]' }, author_association: 'NONE', body: `${STALE_MARKER}\nreminder` }
    const labeled = [{ event: 'labeled', label: { name: 'needs-info' }, created_at: daysAgo(30) }]
    const issues = {
      70: { number: 70, state: 'open', user: { login: 'rep70' }, labels: [{ name: 'needs-info' }] },
      71: { number: 71, state: 'open', labels: [{ name: 'duplicate' }] },
      72: { number: 72, state: 'open', labels: [{ name: 'duplicate' }] },
      73: { number: 73, state: 'open', user: { login: 'rep73' }, labels: [{ name: 'needs-info' }] },
      74: { number: 74, state: 'open', user: { login: 'rep74' }, labels: [{ name: 'needs-info' }] },
      75: { number: 75, state: 'open', labels: [{ name: 'duplicate' }] },
      76: { number: 76, state: 'open', labels: [{ name: 'duplicate' }] },
    }
    // Second (fresh) reads reflect changes made while the run was busy elsewhere.
    const fresh = {
      issue: {
        72: { ...issues[72], labels: [] },
        73: { ...issues[73], labels: [{ name: 'needs-info' }, { name: 'do-not-close' }] },
      },
      comments: {
        70: [warning, { created_at: daysAgo(0), user: { login: 'rep70' }, author_association: 'NONE', body: 'Logs attached.' }],
        76: [{ author_association: 'OWNER', body: 'Not a duplicate of #760 after all.', created_at: daysAgo(0) }],
      },
      canonical: { 710: { number: 710, state: 'open', state_reason: 'reopened' } },
    }
    const reads = new Map()
    const readCount = (key) => {
      const n = (reads.get(key) || 0) + 1
      reads.set(key, n)
      return n
    }
    const writes = []
    const fetchImpl = async (url, init = {}) => {
      const method = init.method || 'GET'
      if (url.endsWith('/graphql')) return graphqlEmpty()
      if (method !== 'GET') {
        writes.push({ method, issue: Number(/\/issues\/(\d+)/u.exec(url)[1]) })
        return jsonResp({})
      }
      if (url.includes('/pulls?state=open')) return jsonResp([])
      if (url.includes('labels=duplicate')) return jsonResp([issues[71], issues[72], issues[75], issues[76]])
      if (url.includes('labels=needs-info')) return jsonResp([issues[70], issues[73], issues[74]])
      const m = /\/issues\/(\d+)(\/[a-z]+)?/u.exec(url)
      const num = Number(m[1])
      const sub = m[2] || ''
      const n = readCount(`${num}${sub}`)
      if (sub === '/timeline') {
        return jsonResp([{ event: 'marked_as_duplicate', canonical: { number: num * 10 }, created_at: daysAgo(5) }])
      }
      if (sub === '/events') return jsonResp(labeled)
      if (sub === '/comments') {
        if (n > 1 && fresh.comments[num]) return jsonResp(fresh.comments[num])
        return jsonResp(issues[num]?.labels.some((l) => l.name === 'needs-info') ? [warning] : [])
      }
      if (num >= 700) {
        if (n > 1 && fresh.canonical[num]) return jsonResp(fresh.canonical[num])
        return jsonResp({ number: num, state: 'closed', state_reason: 'completed' })
      }
      return jsonResp((n > 0 && fresh.issue[num]) || issues[num])
    }

    const res = await runIssueHousekeeping({ repo: 'Fei-Craft/DS-Bot', token: 'fake', dryRun: false, now: NOW, fetchImpl })

    const skipReason = (issue) => res.skipped.find((s) => s.issue === issue)?.reason
    assert.equal(skipReason(70), 'revalidated:author-replied-awaiting-triage')
    assert.equal(skipReason(71), 'revalidated:canonical-not-completed:#710(open/reopened)')
    assert.equal(skipReason(72), 'revalidated:missing-duplicate-label')
    assert.equal(skipReason(73), 'revalidated:protected-label:do-not-close')
    assert.equal(skipReason(76), 'revalidated:canonical-changed')
    // Unchanged issues still act; nothing else is written.
    assert.deepEqual(res.actions.map((a) => a.issue).sort((a, b) => a - b), [74, 75])
    // Close first; the explanatory comment only follows a successful close.
    assert.deepEqual(writes, [
      { method: 'PATCH', issue: 75 },
      { method: 'POST', issue: 75 },
      { method: 'PATCH', issue: 74 },
      { method: 'POST', issue: 74 },
    ])
    for (const num of [70, 71, 72, 73, 74, 75]) {
      assert.ok((reads.get(String(num)) || 0) >= 1, `issue #${num} must be re-read before writing`)
    }
    // #76's fresh comments already change the canonical target, so it is skipped from that re-read.
    assert.ok(reads.get('76/comments') >= 2)
    assert.ok(reads.get('70/comments') >= 2 && reads.get('70/events') >= 2)
    assert.ok(reads.get('710') >= 2, 'canonical issue must be re-read before closing the duplicate')

    // A failing re-read cancels the write instead of acting on stale data.
    const failingWrites = []
    const failing = await runIssueHousekeeping({
      repo: 'Fei-Craft/DS-Bot',
      token: 'fake',
      dryRun: false,
      now: NOW,
      fetchImpl: async (url, init = {}) => {
        const method = init.method || 'GET'
        if (url.endsWith('/graphql')) return graphqlEmpty()
        if (method !== 'GET') failingWrites.push(url)
        if (url.includes('/pulls?state=open')) return jsonResp([])
        if (url.includes('labels=duplicate')) return jsonResp([])
        if (url.includes('labels=needs-info')) return jsonResp([issues[74]])
        if (url.includes('/events')) return jsonResp(labeled)
        if (url.includes('/comments')) return jsonResp([warning])
        if (url.endsWith('/issues/74')) return { ok: false, status: 404, headers: { get: () => '' }, text: async () => '{"message":"Not Found"}' }
        return jsonResp({})
      },
    })
    assert.equal(failingWrites.length, 0)
    assert.equal(failing.actions.length, 0)
    assert.equal(failing.skipped.find((s) => s.issue === 74)?.reason, 'revalidated:issue-unavailable')
  })

  it('re-fetches the open PR list before every write and fails closed when that refresh fails (P1-4)', async () => {
    const graphqlEmpty = () => jsonResp({
      data: {
        repository: {
          issue: {
            closedByPullRequestsReferences: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
            timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          },
        },
      },
    })
    const warning = { created_at: daysAgo(10), user: { login: 'github-actions[bot]' }, author_association: 'NONE', body: `${STALE_MARKER}\nreminder` }
    const labeled = [{ event: 'labeled', label: { name: 'needs-info' }, created_at: daysAgo(30) }]
    const issues = {
      80: { number: 80, state: 'open', user: { login: 'rep80' }, labels: [{ name: 'needs-info' }] },
      81: { number: 81, state: 'open', user: { login: 'rep81' }, labels: [{ name: 'needs-info' }] },
      82: { number: 82, state: 'open', user: { login: 'rep82' }, labels: [{ name: 'needs-info' }] },
      83: { number: 83, state: 'open', labels: [{ name: 'duplicate' }] },
      84: { number: 84, state: 'open', user: { login: 'rep84' }, labels: [{ name: 'needs-info' }] },
    }
    // PRs opened while the run was busy: referenced by title (#80), body URL (#81), branch name
    // (#82), and a duplicate (#83). #84 has no new PR and must still close.
    const freshPrs = [
      { number: 900, title: 'fix: timeout (#80)', body: '', head: { ref: 'chore/misc' } },
      { number: 901, title: 'docs: notes', body: 'See https://github.com/Fei-Craft/DS-Bot/issues/81', head: { ref: 'docs/notes' } },
      { number: 902, title: 'feat: new', body: '', head: { ref: 'fix/82-crash' } },
      { number: 903, title: 'fix: dup root cause', body: 'Refs #83', head: { ref: 'chore/dup' } },
    ]
    const makeFetch = ({ failPrRefresh = false } = {}) => {
      let prReads = 0
      const writes = []
      const fetchImpl = async (url, init = {}) => {
        const method = init.method || 'GET'
        if (url.endsWith('/graphql')) return graphqlEmpty()
        if (method !== 'GET') {
          writes.push({ method, issue: Number(/\/issues\/(\d+)/u.exec(url)[1]) })
          return jsonResp({})
        }
        if (url.includes('/pulls?state=open')) {
          prReads += 1
          if (prReads === 1) return jsonResp([])
          if (failPrRefresh) return jsonResp({ message: 'boom' }, 502)
          return jsonResp(freshPrs)
        }
        if (url.includes('labels=duplicate')) return jsonResp([issues[83]])
        if (url.includes('labels=needs-info')) return jsonResp([issues[80], issues[81], issues[82], issues[84]])
        const m = /\/issues\/(\d+)(\/[a-z]+)?/u.exec(url)
        const num = Number(m[1])
        const sub = m[2] || ''
        if (sub === '/timeline') return jsonResp([{ event: 'marked_as_duplicate', canonical: { number: 830 }, created_at: daysAgo(5) }])
        if (sub === '/events') return jsonResp(labeled)
        if (sub === '/comments') return jsonResp(num === 83 ? [] : [warning])
        if (num === 830) return jsonResp({ number: 830, state: 'closed', state_reason: 'completed' })
        return jsonResp(issues[num])
      }
      return { fetchImpl, writes, prReads: () => prReads }
    }

    const live = makeFetch()
    const res = await runIssueHousekeeping({ repo: 'Fei-Craft/DS-Bot', token: 'fake', dryRun: false, now: NOW, fetchImpl: live.fetchImpl })
    const skipReason = (r, issue) => r.skipped.find((s) => s.issue === issue)?.reason
    for (const num of [80, 81, 82, 83]) {
      assert.equal(skipReason(res, num), 'revalidated:has-open-pr', `#${num} gained an open PR before the write`)
    }
    assert.deepEqual(res.actions.map((a) => a.issue), [84])
    assert.deepEqual(live.writes, [{ method: 'PATCH', issue: 84 }, { method: 'POST', issue: 84 }])
    assert.ok(live.prReads() >= 6, 'every write must re-fetch the open PR list')

    const broken = makeFetch({ failPrRefresh: true })
    const failed = await runIssueHousekeeping({ repo: 'Fei-Craft/DS-Bot', token: 'fake', dryRun: false, now: NOW, fetchImpl: broken.fetchImpl })
    assert.deepEqual(broken.writes, [])
    assert.deepEqual(failed.actions, [])
    for (const num of [80, 81, 82, 83, 84]) {
      assert.match(skipReason(failed, num) || '', /^revalidated:open-pr-refresh-failed/u, `#${num} must fail closed`)
    }
  })

  it('joins Markdown soft line breaks before parsing maintainer duplicate negations (P1-5)', () => {
    const issue = { number: 50, state: 'open', labels: [{ name: 'duplicate' }] }
    const canon = (body) => extractCanonicalIssueNumbers({
      issue,
      comments: [{ author_association: 'OWNER', body, created_at: daysAgo(1) }],
    })
    assert.deepEqual(canon('This is not\na duplicate of #99'), [])
    assert.deepEqual(canon('This is not\r\na duplicate of #99'), [])
    assert.deepEqual(canon('- This is not\n  a duplicate of #99'), [])
    assert.deepEqual(canon('Not a duplicate of #98,\nor of #99'), [])
    // A later maintainer soft-wrapped retraction invalidates an earlier claim.
    assert.deepEqual(extractCanonicalIssueNumbers({
      issue,
      comments: [
        { author_association: 'OWNER', body: 'Duplicate of #99', created_at: daysAgo(3) },
        { author_association: 'MEMBER', body: '这个不是\n#99 的重复单', created_at: daysAgo(1) },
      ],
    }), [])
    // Paragraph, list-item, heading, and code-block boundaries keep statements independent.
    assert.deepEqual(canon('This is not ideal.\n\nDuplicate of #99'), [99])
    assert.deepEqual(canon('Not related to #98\n- Duplicate of #99'), [99])
    assert.deepEqual(canon('## Not urgent\nDuplicate of #99'), [99])
    assert.deepEqual(canon('Not\n```\nnote\n```\nduplicate of #99'), [99])
    assert.deepEqual(canon('Duplicate of\n#99'), [99])
  })

  it('treats an author reply in the same second as the needs-info label as a reply (P2-2)', () => {
    const issue = { number: 60, state: 'open', user: { login: 'reporter' }, labels: [{ name: 'needs-info' }] }
    const labeledAt = daysAgo(30)
    const verdict = evaluateNeedsInfoIssue({
      issue,
      events: [{ event: 'labeled', label: { name: 'needs-info' }, created_at: labeledAt }],
      comments: [
        { created_at: labeledAt, user: { login: 'reporter' }, author_association: 'NONE', body: 'Here are the logs.' },
        { created_at: daysAgo(20), user: { login: 'github-actions[bot]' }, author_association: 'NONE', body: `${STALE_MARKER}\nreminder` },
      ],
      now: NOW,
    })
    assert.equal(verdict.action, 'skip')
    assert.equal(verdict.reason, 'author-replied-awaiting-triage')

    // A reply strictly before the label is not a reply to it.
    const earlier = evaluateNeedsInfoIssue({
      issue,
      events: [{ event: 'labeled', label: { name: 'needs-info' }, created_at: labeledAt }],
      comments: [
        { created_at: daysAgo(31), user: { login: 'reporter' }, author_association: 'NONE', body: 'Original report details.' },
        { created_at: daysAgo(20), user: { login: 'github-actions[bot]' }, author_association: 'NONE', body: `${STALE_MARKER}\nreminder` },
      ],
      now: NOW,
    })
    assert.equal(earlier.action, 'close')
  })

  it('counts a human comment in the same second as the needs-info reminder as activity (P1-5)', () => {
    const issue = { number: 61, state: 'open', user: { login: 'reporter' }, labels: [{ name: 'needs-info' }] }
    const warnedAt = daysAgo(10)
    const verdict = evaluateNeedsInfoIssue({
      issue,
      events: [{ event: 'labeled', label: { name: 'needs-info' }, created_at: daysAgo(30) }],
      comments: [
        { created_at: warnedAt, user: { login: 'github-actions[bot]' }, author_association: 'NONE', body: `${STALE_MARKER}\nreminder` },
        { created_at: warnedAt, user: { login: 'helper' }, author_association: 'NONE', body: 'Same here on 0.4.14.' },
      ],
      now: NOW,
    })
    assert.notEqual(verdict.action, 'close', 'a same-second human reply must never let the reminder expire into a close')
  })

  it('runs the final author-reply / state / open-PR re-check after every slow GraphQL query and closes before commenting (P1-5)', async () => {
    const graphqlEmpty = () => jsonResp({
      data: {
        repository: {
          issue: {
            closedByPullRequestsReferences: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
            timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          },
        },
      },
    })
    const warning = { created_at: daysAgo(10), user: { login: 'github-actions[bot]' }, author_association: 'NONE', body: `${STALE_MARKER}\nreminder` }
    const labeled = [{ event: 'labeled', label: { name: 'needs-info' }, created_at: daysAgo(30) }]
    const issues = {
      90: { number: 90, state: 'open', user: { login: 'rep90' }, labels: [{ name: 'needs-info' }] },
      91: { number: 91, state: 'open', user: { login: 'rep91' }, labels: [{ name: 'needs-info' }] },
      92: { number: 92, state: 'open', user: { login: 'rep92' }, labels: [{ name: 'needs-info' }] },
      93: { number: 93, state: 'open', labels: [{ name: 'duplicate' }] },
      94: { number: 94, state: 'open', user: { login: 'rep94' }, labels: [{ name: 'needs-info' }] },
    }
    // Changes that land only while the per-issue revalidation GraphQL query is in flight.
    const changedDuringGraphql = {
      90: { comments: [warning, { created_at: daysAgo(0), user: { login: 'rep90' }, author_association: 'NONE', body: 'Logs attached.' }] },
      91: { issue: { ...issues[91], state: 'closed' } },
      92: { prs: [{ number: 920, title: 'fix: crash (#92)', body: '', head: { ref: 'chore/x' } }] },
      93: { comments: [{ author_association: 'NONE', body: 'x' }], issue: { ...issues[93], state: 'closed' } },
    }
    const graphqlCalls = new Map()
    const changed = new Set()
    const writes = []
    const fetchImpl = async (url, init = {}) => {
      const method = init.method || 'GET'
      if (url.endsWith('/graphql')) {
        const num = JSON.parse(init.body).variables.number
        const n = (graphqlCalls.get(num) || 0) + 1
        graphqlCalls.set(num, n)
        // The first GraphQL call is the scan; the second one belongs to the pre-write revalidation.
        if (n >= 2 && changedDuringGraphql[num]) changed.add(num)
        return graphqlEmpty()
      }
      if (method !== 'GET') {
        writes.push({ method, issue: Number(/\/issues\/(\d+)/u.exec(url)[1]) })
        return jsonResp({})
      }
      if (url.includes('/pulls?state=open')) {
        return jsonResp([...changed].flatMap((num) => changedDuringGraphql[num].prs || []))
      }
      if (url.includes('labels=duplicate')) return jsonResp([issues[93]])
      if (url.includes('labels=needs-info')) return jsonResp([issues[90], issues[91], issues[92], issues[94]])
      const m = /\/issues\/(\d+)(\/[a-z]+)?/u.exec(url)
      const num = Number(m[1])
      const sub = m[2] || ''
      const now = changed.has(num) ? changedDuringGraphql[num] : {}
      if (sub === '/timeline') return jsonResp([{ event: 'marked_as_duplicate', canonical: { number: 930 }, created_at: daysAgo(5) }])
      if (sub === '/events') return jsonResp(labeled)
      if (sub === '/comments') return jsonResp(now.comments || (num === 93 ? [] : [warning]))
      if (num === 930) return jsonResp({ number: 930, state: 'closed', state_reason: 'completed' })
      return jsonResp(now.issue || issues[num])
    }

    const res = await runIssueHousekeeping({ repo: 'Fei-Craft/DS-Bot', token: 'fake', dryRun: false, now: NOW, fetchImpl })
    const skipReason = (issue) => res.skipped.find((s) => s.issue === issue)?.reason
    assert.equal(skipReason(90), 'revalidated:author-replied-awaiting-triage')
    assert.equal(skipReason(91), 'revalidated:not-open-issue')
    assert.equal(skipReason(92), 'revalidated:has-open-pr')
    assert.equal(skipReason(93), 'revalidated:not-open-issue')
    assert.deepEqual(res.actions.map((a) => a.issue), [94])
    assert.deepEqual(writes, [{ method: 'PATCH', issue: 94 }, { method: 'POST', issue: 94 }])

    // A failed close never leaves a "closing" comment behind and is recorded without throwing.
    const failedWrites = []
    const failedRes = await runIssueHousekeeping({
      repo: 'Fei-Craft/DS-Bot',
      token: 'fake',
      dryRun: false,
      now: NOW,
      fetchImpl: async (url, init = {}) => {
        const method = init.method || 'GET'
        if (url.endsWith('/graphql')) return graphqlEmpty()
        if (method !== 'GET') {
          failedWrites.push(method)
          return method === 'PATCH' ? jsonResp({ message: 'Forbidden' }, 403) : jsonResp({})
        }
        if (url.includes('/pulls?state=open')) return jsonResp([])
        if (url.includes('labels=duplicate')) return jsonResp([])
        if (url.includes('labels=needs-info')) return jsonResp([issues[94]])
        if (url.includes('/events')) return jsonResp(labeled)
        if (url.includes('/comments')) return jsonResp([warning])
        return jsonResp(issues[94])
      },
    })
    assert.deepEqual(failedWrites, ['PATCH'])
    assert.deepEqual(failedRes.actions, [])
    assert.equal(failedRes.errors.length, 1)
    assert.match(failedRes.errors[0].message, /GitHub API 403/u)
    assert.equal(failedRes.skipped.find((s) => s.issue === 94)?.reason, 'write-failed:403')
  })

  it('skips duplicate comments naming several or ambiguous targets instead of taking the first one (P1-6)', () => {
    const issue = { number: 50, state: 'open', labels: [{ name: 'duplicate' }] }
    const canon = (body) => extractCanonicalIssueNumbers({
      issue,
      repo: 'Fei-Craft/DS-Bot',
      comments: [{ author_association: 'OWNER', body, created_at: daysAgo(1) }],
    })
    assert.deepEqual(canon('Duplicate of #99'), [99])
    assert.deepEqual(canon('Duplicate of #99 and #100'), [])
    assert.deepEqual(canon('Duplicate of #99, #100'), [])
    assert.deepEqual(canon('Duplicate of #99 or #100'), [])
    assert.deepEqual(canon('重复单：原单 #99 和 #100'), [])
    assert.deepEqual(canon('Duplicate of #99 (see also #100)'), [])
    assert.deepEqual(canon('Duplicate of #99 and Fei-Craft/other#100'), [])
    // A self reference or a separately negated target stays unambiguous.
    assert.deepEqual(canon('Duplicate of #99, not #100'), [99])
    assert.deepEqual(canon('Duplicate of #99 (this is #50)'), [99])
  })

  it('keeps the owner/repo of cross-repository canonical issues and verifies the duplicate side is this issue (P1-6)', async () => {
    const issue = { number: 50, state: 'open', labels: [{ name: 'duplicate' }] }
    const canon = (timelineEvents, comments = []) => extractCanonicalIssueNumbers({ issue, repo: 'Fei-Craft/DS-Bot', timelineEvents, comments })
    const self = { number: 50, repository: { full_name: 'Fei-Craft/DS-Bot' } }

    assert.deepEqual(canon([{ event: 'marked_as_duplicate', canonical: { number: 99, repository: { full_name: 'owner/other-repo' } }, duplicate: self, created_at: daysAgo(2) }]), ['owner/other-repo#99'])
    assert.deepEqual(canon([{ event: 'marked_as_duplicate', canonical: { number: 99, html_url: 'https://github.com/owner/other-repo/issues/99' }, created_at: daysAgo(2) }]), ['owner/other-repo#99'])
    assert.deepEqual(canon([{ event: 'marked_as_duplicate', canonical: { number: 99, repository_url: 'https://api.github.com/repos/owner/other-repo' }, created_at: daysAgo(2) }]), ['owner/other-repo#99'])
    // Same number in this repository stays a plain issue number.
    assert.deepEqual(canon([{ event: 'marked_as_duplicate', canonical: { number: 99, repository: { full_name: 'fei-craft/ds-bot' } }, duplicate: self, created_at: daysAgo(2) }]), [99])
    // A cross-repo canonical with the same number as this issue is not this issue.
    assert.deepEqual(canon([{ event: 'marked_as_duplicate', canonical: { number: 50, repository: { full_name: 'owner/other-repo' } }, duplicate: self, created_at: daysAgo(2) }]), ['owner/other-repo#50'])
    // The duplicate side must be this issue (same number AND same repository).
    assert.deepEqual(canon([{ event: 'marked_as_duplicate', canonical: { number: 99 }, duplicate: { number: 51 }, created_at: daysAgo(2) }]), [])
    assert.deepEqual(canon([{ event: 'marked_as_duplicate', canonical: { number: 99 }, duplicate: { number: 50, repository: { full_name: 'owner/other-repo' } }, created_at: daysAgo(2) }]), [])
    // Unmarking a cross-repo target removes exactly that target.
    assert.deepEqual(canon([
      { event: 'marked_as_duplicate', canonical: { number: 99, repository: { full_name: 'owner/other-repo' } }, duplicate: self, created_at: daysAgo(3) },
      { event: 'unmarked_as_duplicate', canonical: { number: 99 }, duplicate: self, created_at: daysAgo(2) },
    ]), ['owner/other-repo#99'])
    assert.deepEqual(canon([
      { event: 'marked_as_duplicate', canonical: { number: 99, repository: { full_name: 'owner/other-repo' } }, duplicate: self, created_at: daysAgo(3) },
      { event: 'unmarked_as_duplicate', canonical: { number: 99, repository: { full_name: 'owner/other-repo' } }, duplicate: self, created_at: daysAgo(2) },
    ]), [])
    // Maintainer comments keep the repository too.
    assert.deepEqual(canon([], [{ author_association: 'OWNER', body: 'Duplicate of owner/other-repo#99', created_at: daysAgo(1) }]), ['owner/other-repo#99'])
    assert.deepEqual(canon([], [{ author_association: 'OWNER', body: 'Duplicate of Fei-Craft/DS-Bot#99', created_at: daysAgo(1) }]), [99])

    // End to end: the canonical issue is read from its own repository, never this repo's #99.
    const reads = []
    const writes = []
    const res = await runIssueHousekeeping({
      repo: 'Fei-Craft/DS-Bot',
      token: 'fake',
      dryRun: false,
      now: NOW,
      fetchImpl: async (url, init = {}) => {
        const method = init.method || 'GET'
        if (url.endsWith('/graphql')) {
          return jsonResp({ data: { repository: { issue: {
            closedByPullRequestsReferences: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
            timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          } } } })
        }
        if (method !== 'GET') {
          writes.push(`${method} ${url}`)
          return jsonResp({})
        }
        reads.push(url)
        if (url.includes('/pulls?state=open')) return jsonResp([])
        if (url.includes('labels=duplicate')) return jsonResp([issue])
        if (url.includes('labels=needs-info')) return jsonResp([])
        if (url.endsWith('/issues/50/timeline?per_page=100')) {
          return jsonResp([{ event: 'marked_as_duplicate', canonical: { number: 99, repository: { full_name: 'owner/other-repo' } }, duplicate: self, created_at: daysAgo(2) }])
        }
        if (url.endsWith('/issues/50/comments?per_page=100')) return jsonResp([])
        if (url.endsWith('/repos/owner/other-repo/issues/99')) {
          return jsonResp({ number: 99, state: 'closed', state_reason: 'completed', repository_url: 'https://api.github.com/repos/owner/other-repo' })
        }
        if (url.endsWith('/repos/Fei-Craft/DS-Bot/issues/99')) return jsonResp({ number: 99, state: 'open', state_reason: null })
        if (url.endsWith('/repos/Fei-Craft/DS-Bot/issues/50')) return jsonResp(issue)
        throw new Error(`unexpected ${url}`)
      },
    })
    assert.ok(!reads.some((u) => u.endsWith('/repos/Fei-Craft/DS-Bot/issues/99')), 'must never read this repo\'s #99 for a cross-repo canonical')
    assert.ok(reads.some((u) => u.endsWith('/repos/owner/other-repo/issues/99')))
    assert.deepEqual(res.actions.map((a) => a.issue), [50])
    assert.equal(writes.length, 2)
    assert.match(writes[0], /^PATCH .*\/repos\/Fei-Craft\/DS-Bot\/issues\/50$/u)
  })

  it('never retries a failed close PATCH on 5xx, records the error, continues other issues, while still retrying read-only GET/GraphQL (R6-4)', async () => {
    const graphqlEmpty = () => jsonResp({
      data: {
        repository: {
          issue: {
            closedByPullRequestsReferences: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
            timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          },
        },
      },
    })
    const warning = { created_at: daysAgo(10), user: { login: 'github-actions[bot]' }, author_association: 'NONE', body: `${STALE_MARKER}\nreminder` }
    const labeled = [{ event: 'labeled', label: { name: 'needs-info' }, created_at: daysAgo(30) }]
    const issues = {
      101: { number: 101, state: 'open', user: { login: 'rep101' }, labels: [{ name: 'needs-info' }] },
      102: { number: 102, state: 'open', user: { login: 'rep102' }, labels: [{ name: 'needs-info' }] },
    }
    const writes = []
    let failedFirstGet = false
    let failedFirstGraphql = false
    const res = await runIssueHousekeeping({
      repo: 'Fei-Craft/DS-Bot',
      token: 'fake',
      dryRun: false,
      now: NOW,
      fetchImpl: async (url, init = {}) => {
        const method = init.method || 'GET'
        if (url.endsWith('/graphql')) {
          if (!failedFirstGraphql) {
            failedFirstGraphql = true
            return jsonResp({ message: 'Transient GraphQL 502' }, 502)
          }
          return graphqlEmpty()
        }
        if (method !== 'GET') {
          const num = Number(/\/issues\/(\d+)/u.exec(url)[1])
          writes.push(`${method} ${num}`)
          if (method === 'PATCH' && num === 101) return jsonResp({ message: 'Bad Gateway' }, 502)
          return jsonResp({})
        }
        if (url.includes('/pulls?state=open')) {
          if (!failedFirstGet) {
            failedFirstGet = true
            return jsonResp({ message: 'Transient GET 502' }, 502)
          }
          return jsonResp([])
        }
        if (url.includes('labels=duplicate')) return jsonResp([])
        if (url.includes('labels=needs-info')) return jsonResp([issues[101], issues[102]])
        if (url.includes('/events')) return jsonResp(labeled)
        if (url.includes('/comments')) return jsonResp([warning])
        const num = Number(/\/issues\/(\d+)/u.exec(url)[1])
        return jsonResp(issues[num])
      },
    })
    assert.equal(failedFirstGet, true)
    assert.equal(failedFirstGraphql, true)
    // PATCH for #101 must only be attempted once (no retry), no comment posted for #101,
    // and #102 still gets closed and commented.
    assert.deepEqual(writes, ['PATCH 101', 'PATCH 102', 'POST 102'])
    assert.deepEqual(res.actions.map((a) => a.issue), [102])
    assert.equal(res.errors.length, 1)
    assert.equal(res.errors[0].issue, 101)
    assert.equal(res.skipped.find((s) => s.issue === 101)?.reason, 'write-failed:502')
  })

  it('re-reads source issue labels, events, and comments AFTER slow open-PR / canonical queries before closing (R6-5)', async () => {
    const graphqlEmpty = () => jsonResp({
      data: {
        repository: {
          issue: {
            closedByPullRequestsReferences: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
            timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          },
        },
      },
    })
    const warning = { created_at: daysAgo(10), user: { login: 'github-actions[bot]' }, author_association: 'NONE', body: `${STALE_MARKER}\nreminder` }
    const labeled = [{ event: 'labeled', label: { name: 'needs-info' }, created_at: daysAgo(30) }]
    const issues = {
      110: { number: 110, state: 'open', labels: [{ name: 'duplicate' }] },
      111: { number: 111, state: 'open', labels: [{ name: 'duplicate' }] },
      112: { number: 112, state: 'open', user: { login: 'rep112' }, labels: [{ name: 'needs-info' }] },
      113: { number: 113, state: 'open', user: { login: 'rep113' }, labels: [{ name: 'needs-info' }] },
      114: { number: 114, state: 'open', user: { login: 'rep114' }, labels: [{ name: 'needs-info' }] },
    }
    // Mutate state ONLY when slow revalidation queries run:
    // - #110 gains `do-not-close` label during the open-PR list refresh
    // - #111 gets a maintainer retraction comment during the canonical issue lookup
    // - #112 gains `P0` label during the open-PR list refresh
    // - #113 gets an author reply during the open-PR list refresh
    // - #114 stays unchanged and closes
    let activeRevalIssue = 0
    const graphqlCounts = new Map()
    const mutatedAfterSlowQuery = new Set()
    const writes = []
    const fetchImpl = async (url, init = {}) => {
      const method = init.method || 'GET'
      if (url.endsWith('/graphql')) {
        const num = JSON.parse(init.body).variables.number
        const count = (graphqlCounts.get(num) || 0) + 1
        graphqlCounts.set(num, count)
        if (count >= 2) activeRevalIssue = num
        return graphqlEmpty()
      }
      if (method !== 'GET') {
        writes.push(`${method} ${Number(/\/issues\/(\d+)/u.exec(url)[1])}`)
        return jsonResp({})
      }
      if (url.includes('/pulls?state=open')) {
        if (activeRevalIssue === 110 || activeRevalIssue === 112 || activeRevalIssue === 113) {
          mutatedAfterSlowQuery.add(activeRevalIssue)
        }
        return jsonResp([])
      }
      if (url.includes('labels=duplicate')) return jsonResp([issues[110], issues[111]])
      if (url.includes('labels=needs-info')) return jsonResp([issues[112], issues[113], issues[114]])
      const m = /\/issues\/(\d+)(\/[a-z]+)?/u.exec(url)
      const num = Number(m[1])
      const sub = m[2] || ''
      if (num === 1100 || num === 1110) {
        if (num === 1110 && activeRevalIssue === 111) mutatedAfterSlowQuery.add(111)
        return jsonResp({ number: num, state: 'closed', state_reason: 'completed' })
      }
      if (sub === '/timeline') {
        return jsonResp([{ event: 'marked_as_duplicate', canonical: { number: num * 10 }, created_at: daysAgo(5) }])
      }
      if (sub === '/events') return jsonResp(labeled)
      if (sub === '/comments') {
        if (num === 111 && mutatedAfterSlowQuery.has(111)) {
          return jsonResp([{ author_association: 'OWNER', body: 'Not a duplicate of #1110', created_at: daysAgo(0) }])
        }
        if (num === 113 && mutatedAfterSlowQuery.has(113)) {
          return jsonResp([warning, { created_at: daysAgo(0), user: { login: 'rep113' }, author_association: 'NONE', body: 'Added logs' }])
        }
        return jsonResp(num >= 112 ? [warning] : [])
      }
      if (num === 110 && mutatedAfterSlowQuery.has(110)) {
        return jsonResp({ ...issues[110], labels: [{ name: 'duplicate' }, { name: 'do-not-close' }] })
      }
      if (num === 112 && mutatedAfterSlowQuery.has(112)) {
        return jsonResp({ ...issues[112], labels: [{ name: 'needs-info' }, { name: 'P0' }] })
      }
      return jsonResp(issues[num])
    }

    const res = await runIssueHousekeeping({ repo: 'Fei-Craft/DS-Bot', token: 'fake', dryRun: false, now: NOW, fetchImpl })
    const skipReason = (issue) => res.skipped.find((s) => s.issue === issue)?.reason
    assert.equal(skipReason(110), 'revalidated:protected-label:do-not-close')
    assert.equal(skipReason(111), 'revalidated:canonical-changed')
    assert.equal(skipReason(112), 'revalidated:protected-label:p0')
    assert.equal(skipReason(113), 'revalidated:author-replied-awaiting-triage')
    assert.deepEqual(res.actions.map((a) => a.issue), [114])
    assert.deepEqual(writes, ['PATCH 114', 'POST 114'])
  })

  it('normalizes cross-repo duplicate keys to lowercase and extracts dotted repo refs before splitting clauses (R6-6)', () => {
    const issue = { number: 50, state: 'open', labels: [{ name: 'duplicate' }] }
    const self = { number: 50, repository: { full_name: 'Fei-Craft/DS-Bot' } }
    const canon = (timelineEvents, comments = []) => extractCanonicalIssueNumbers({
      issue,
      repo: 'Fei-Craft/DS-Bot',
      timelineEvents,
      comments,
    })

    // Case-insensitive normalization across comments & timeline events.
    assert.deepEqual(
      canon([], [{ author_association: 'OWNER', body: 'Duplicate of Other/Repo#789', created_at: daysAgo(2) }]),
      ['other/repo#789'],
    )
    assert.deepEqual(
      canon([], [
        { author_association: 'OWNER', body: 'Duplicate of Other/Repo#789', created_at: daysAgo(3) },
        { author_association: 'MEMBER', body: 'Not a duplicate of other/repo#789', created_at: daysAgo(1) },
      ]),
      [],
    )
    assert.deepEqual(
      canon(
        [{ event: 'marked_as_duplicate', canonical: { number: 789, repository: { full_name: 'Other/Repo' } }, duplicate: self, created_at: daysAgo(3) }],
        [{ author_association: 'OWNER', body: 'Duplicate of other/repo#789', created_at: daysAgo(2) }],
      ),
      ['other/repo#789'],
    )
    assert.deepEqual(
      canon([
        { event: 'marked_as_duplicate', canonical: { number: 789, repository: { full_name: 'Other/Repo' } }, duplicate: self, created_at: daysAgo(3) },
        { event: 'unmarked_as_duplicate', canonical: { number: 789, repository: { full_name: 'other/repo' } }, duplicate: self, created_at: daysAgo(2) },
      ]),
      [],
    )

    // Dotted repository names (e.g. `other/test.repo#789`) must not be truncated by sentence splitting.
    assert.deepEqual(
      canon([], [{ author_association: 'OWNER', body: 'Duplicate of other/test.repo#789', created_at: daysAgo(2) }]),
      ['other/test.repo#789'],
    )
    assert.deepEqual(
      canon([], [{ author_association: 'OWNER', body: 'Duplicate of Other/Test.Repo#789.', created_at: daysAgo(2) }]),
      ['other/test.repo#789'],
    )
    assert.deepEqual(
      canon([], [{ author_association: 'OWNER', body: 'Duplicate of other/test.repo#789, not other/foo.bar#123.', created_at: daysAgo(2) }]),
      ['other/test.repo#789'],
    )
    assert.deepEqual(
      canon([], [
        { author_association: 'OWNER', body: 'Duplicate of other/test.repo#789', created_at: daysAgo(3) },
        { author_association: 'OWNER', body: 'Not a duplicate of Other/Test.Repo#789.', created_at: daysAgo(1) },
      ]),
      [],
    )
    // Multi-target continuation with a dotted repo ref must stay ambiguous and fail closed.
    assert.deepEqual(
      canon([], [{ author_association: 'OWNER', body: 'Duplicate of #99, other/test.repo#789', created_at: daysAgo(1) }]),
      [],
    )
    // Targeted negation of a dotted repo ref must not retract a distinct active target.
    assert.deepEqual(
      canon([], [
        { author_association: 'OWNER', body: 'Duplicate of #99', created_at: daysAgo(3) },
        { author_association: 'OWNER', body: 'Not a duplicate of other/test.repo#789', created_at: daysAgo(1) },
      ]),
      [99],
    )
  })
})
