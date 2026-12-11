import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = join(__dirname, '..')
const REPO_ROOT = join(PLUGIN_ROOT, '..')
const WORKFLOWS_DIR = join(REPO_ROOT, '.github', 'workflows')
const harnessBase = process.env.DSH_HARNESS
  ? join(process.env.DSH_HARNESS, 'package.json')
  : join(PLUGIN_ROOT, 'dev', 'harness', 'package.json')
const harnessRequire = createRequire(harnessBase)
const { parse: parseYaml } = harnessRequire('yaml')

function resolveBashExecutable() {
  if (process.platform !== 'win32') return 'bash'
  const candidates = [
    process.env.GIT_BASH,
    join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe'),
    join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'usr', 'bin', 'bash.exe'),
  ].filter(Boolean)
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return 'bash'
}

const BASH_EXE = resolveBashExecutable()

function loadWorkflow(filename) {
  return parseYaml(readFileSync(join(WORKFLOWS_DIR, filename), 'utf8'))
}

function walkFiles(dir, predicate) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, predicate))
    } else if (predicate(full)) {
      out.push(full)
    }
  }
  return out
}

/**
 * Recursively discover all `ds-bot/...` repository-relative paths imported statically
 * from `mobile/src/` (separating runtime sources from `*.test.ts` test files).
 */
function discoverMobileDsBotImports() {
  const mobileSrcDir = join(REPO_ROOT, 'mobile', 'src')
  const runtimeDsBot = new Set()
  const testOnlyDsBot = new Set()
  const importRe = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)/gu

  function resolveRelative(fromFile, spec) {
    if (!spec.startsWith('.')) return null
    const base = resolve(dirname(fromFile), spec)
    for (const candidate of [base, `${base}.js`, `${base}.ts`, `${base}.tsx`, join(base, 'index.js'), join(base, 'index.ts')]) {
      if (existsSync(candidate)) return candidate
    }
    return null
  }

  function traceFrom(startFiles, targetSet) {
    const visited = new Set()
    const queue = [...startFiles]
    while (queue.length > 0) {
      const current = queue.shift()
      if (visited.has(current)) continue
      visited.add(current)
      const text = readFileSync(current, 'utf8')
      for (const match of text.matchAll(importRe)) {
        const spec = match[1] || match[2]
        const resolved = resolveRelative(current, spec)
        if (!resolved) continue
        const rel = relative(REPO_ROOT, resolved).split('\\').join('/')
        if (rel.startsWith('ds-bot/')) {
          targetSet.add(rel)
          queue.push(resolved)
        } else if (rel.startsWith('mobile/src/')) {
          queue.push(resolved)
        }
      }
    }
  }

  const allMobileFiles = walkFiles(mobileSrcDir, (f) => /\.(?:ts|tsx|js|mjs)$/u.test(f))
  const runtimeStarts = allMobileFiles.filter((f) => !/\.test\.(?:ts|tsx|js|mjs)$/u.test(f))
  const testStarts = allMobileFiles.filter((f) => /\.test\.(?:ts|tsx|js|mjs)$/u.test(f))
  traceFrom(runtimeStarts, runtimeDsBot)
  traceFrom(testStarts, testOnlyDsBot)
  return { runtimeDsBot: [...runtimeDsBot].sort(), testOnlyDsBot: [...testOnlyDsBot].sort() }
}

function runClassifier(workflowFile, filesChanged, envOverrides = {}, { baseFiles = {}, headContents = {} } = {}) {
  const wf = loadWorkflow(workflowFile)
  const filterStep = wf.jobs.changes.steps.find((s) => s.id === 'filter')
  assert.ok(filterStep?.run, `${workflowFile}: missing filter step`)

  const dir = mkdtempSync(join(tmpdir(), 'dsb-ci-filter-'))
  const outputFile = join(dir, 'github_output.txt')
  writeFileSync(outputFile, '')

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
    if (res.status !== 0) {
      throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`)
    }
    return res.stdout.trim()
  }

  try {
    git(['init', '-b', 'dev'])
    git(['config', 'user.email', 'test@example.com'])
    git(['config', 'user.name', 'Test'])
    writeFileSync(join(dir, 'README.md'), 'init\n')
    for (const [rel, content] of Object.entries(baseFiles)) {
      const full = join(dir, rel)
      mkdirSync(dirname(full), { recursive: true })
      writeFileSync(full, content)
    }
    git(['add', '.'])
    git(['commit', '-m', 'base'])
    const baseSha = git(['rev-parse', 'HEAD'])
    git(['update-ref', 'refs/remotes/origin/dev', baseSha])
    git(['update-ref', 'refs/remotes/origin/main', baseSha])

    for (const rel of filesChanged) {
      const full = join(dir, rel)
      mkdirSync(dirname(full), { recursive: true })
      writeFileSync(full, headContents[rel] ?? `changed ${rel}\n`)
    }
    git(['add', '.'])
    git(['commit', '--allow-empty', '-m', 'pr change'])
    const headSha = git(['rev-parse', 'HEAD'])

    const res = spawnSync(BASH_EXE, ['-c', filterStep.run], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...gitEnv,
        GITHUB_OUTPUT: outputFile,
        EVENT: 'pull_request',
        REF: 'refs/pull/1/merge',
        BASE_REF: 'dev',
        HEAD_REF: 'fix/sample',
        IS_SAME_REPO: 'true',
        BEFORE: baseSha,
        SHA: headSha,
        PR_NUMBER: '',
        PR_FULL_PACKAGE: 'false',
        PR_HOTFIX: 'false',
        GH_TOKEN: '',
        GH_REPO: '',
        ...envOverrides,
      },
    })
    assert.equal(res.status, 0, `${workflowFile} classifier failed: ${res.stderr}`)

    const out = { _headSha: headSha }
    for (const rawLine of readFileSync(outputFile, 'utf8').split(/\r?\n/)) {
      const line = rawLine.trim()
      const idx = line.indexOf('=')
      if (idx > 0) out[line.slice(0, idx)] = line.slice(idx + 1)
    }
    return out
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('CI workflow separation and path classification', () => {
  it('parses all workflow files and enforces cache isolation, sharding, macOS Intel gate, isolated PR merge guard, and release workflows', () => {
    const testWf = loadWorkflow('test.yml')
    const pkgWf = loadWorkflow('package.yml')
    const fullLabelWf = loadWorkflow('full-package.yml')
    const triageWf = loadWorkflow('pr-triage-labels.yml')
    const mergeGuardWf = loadWorkflow('pr-merge-guard.yml')
    const alphaWf = loadWorkflow('alpha-release.yml')
    const cutReleaseWf = loadWorkflow('cut-release.yml')

    assert.equal(testWf.name, 'Test')
    assert.equal(pkgWf.name, 'Package & Native')
    assert.equal(fullLabelWf.name, 'Full Package (on label)')
    assert.equal(mergeGuardWf.name, 'PR Merge Guard')
    assert.equal(alphaWf.name, 'Alpha Release')
    assert.equal(cutReleaseWf.name, 'Cut Release')
    assert.equal(triageWf.permissions.contents, 'read')
    assert.ok(pkgWf.on.workflow_call?.inputs?.force_full)
    assert.deepEqual(pkgWf.on.push.branches, ['main'])
    assert.deepEqual(fullLabelWf.on.pull_request.types, ['labeled'])
    assert.equal(fullLabelWf.jobs.package.uses, './.github/workflows/package.yml')
    assert.equal(fullLabelWf.jobs.package.with.force_full, true)
    assert.match(String(testWf.concurrency?.group || ''), /test-nightly-dev/, 'test.yml must isolate schedule nightly concurrency lane from push:main')
    assert.match(String(testWf.concurrency?.group || ''), /test-dispatch-/, 'test.yml must isolate workflow_dispatch concurrency lane from push:dev/main')
    assert.match(String(testWf.concurrency?.['cancel-in-progress'] || ''), /refs\/heads\/dev/, 'test.yml must cancel superseded dev pushes')
    assert.match(String(pkgWf.concurrency?.group || ''), /inputs\.force_full/, 'package.yml must isolate forced full-package concurrency lane')
    assert.match(String(pkgWf.concurrency?.group || ''), /package-nightly-dev/, 'package.yml must isolate schedule nightly concurrency lane from push:main')
    assert.match(String(pkgWf.concurrency?.group || ''), /package-dispatch-/, 'package.yml must isolate workflow_dispatch concurrency lane from push:main')
    assert.match(String(triageWf.jobs['sync-labels'].if || ''), /changes\.base/, 'pr-triage-labels.yml must run on PR base retargeting')
    assert.match(String(triageWf.concurrency?.group || ''), /pr-triage-retarget-/, 'pr-triage-labels.yml must isolate base-retarget concurrency lane')
    const triageScript = triageWf.jobs['sync-labels'].steps.find((s) => s.with?.script)?.with?.script || ''
    assert.match(triageScript, /base_ref_changed/, 'pr-triage-labels.yml must durably reject approvals predating base_ref_changed')
    assert.equal(triageWf.jobs['pr-merge-guard'], undefined, 'pr-merge-guard must live in its own workflow file')

    // Isolated pr-merge-guard.yml: no issue_comment/pull_request_review triggers, handles all milestone lifecycle events (including deleted), distinct job vs status context names.
    assert.equal(mergeGuardWf.on.issue_comment, undefined)
    assert.equal(mergeGuardWf.on.pull_request_review, undefined)
    for (const evType of ['opened', 'reopened', 'synchronize', 'edited', 'labeled', 'unlabeled', 'milestoned', 'demilestoned']) {
      assert.ok(mergeGuardWf.on.pull_request_target.types.includes(evType), `pr-merge-guard.yml must trigger on ${evType}`)
    }
    for (const msType of ['created', 'closed', 'opened', 'edited', 'deleted']) {
      assert.ok(mergeGuardWf.on.milestone.types.includes(msType), `pr-merge-guard.yml must trigger on milestone:${msType}`)
    }
    const guardJob = mergeGuardWf.jobs['evaluate-merge-guard']
    assert.ok(guardJob, 'pr-merge-guard.yml must define evaluate-merge-guard job')
    assert.notEqual(guardJob.name, 'PR merge guard', 'job name must differ from commit status context')
    assert.equal(guardJob.permissions?.statuses, 'write')
    const guardScript = guardJob.steps.find((s) => s.with?.script)?.with?.script || ''
    assert.match(guardScript, /evaluatePrMergeGuard/u)
    assert.match(guardScript, /createCommitStatus/u)
    assert.match(guardScript, /context: 'PR merge guard'/u)
    assert.match(guardScript, /context\.eventName === 'milestone'/u)

    const winNextStep = pkgWf.jobs['app-package'].steps.find((s) => s.name === 'Build the next version')
    assert.equal(winNextStep?.env?.ELECTRON_BUILDER_COMPRESSION_LEVEL, '1')

    // test.yml shards Linux unit tests (3 shards), shards Windows unit tests (4 shards), deduplicates harness cache saves,
    // separates browser & Windows jobs, keeps release-milestone gate, and does not couple label-dependent pr-guard into Test result.
    assert.deepEqual(testWf.jobs.test.strategy?.matrix?.shard, [1, 2, 3])
    assert.equal(testWf.jobs.test['runs-on'], 'ubuntu-latest')
    const shardRunStep = testWf.jobs.test.steps.find((s) => String(s.run || '').includes('--test-shard='))
    assert.match(String(shardRunStep?.run || ''), /--test-shard=\$\{\{\s*matrix\.shard\s*\}\}\/3/)
    const testSaveHarness = testWf.jobs.test.steps.find((s) => s.name === 'Save DSH test harness')
    assert.match(String(testSaveHarness?.if || ''), /matrix\.shard == 1/)
    assert.ok(testWf.jobs['test-browser'])
    const browserSaveHarness = testWf.jobs['test-browser'].steps.find((s) => s.name === 'Save DSH test harness')
    assert.match(String(browserSaveHarness?.if || ''), /needs\.changes\.outputs\.ds_bot != 'true'/)
    assert.ok(testWf.jobs['test-windows'])
    assert.equal(testWf.jobs['test-windows']['runs-on'], 'windows-latest')
    assert.deepEqual(testWf.jobs['test-windows'].strategy?.matrix?.shard, [1, 2, 3, 4])
    const winShardRun = testWf.jobs['test-windows'].steps.find((s) => String(s.run || '').includes('test:windows:shard'))
    assert.match(String(winShardRun?.run || ''), /npm run test:windows:shard -- --shard/u)
    const winSaveHarness = testWf.jobs['test-windows'].steps.find((s) => s.name === 'Save DSH test harness')
    assert.match(String(winSaveHarness?.if || ''), /matrix\.shard == 1/u)
    assert.ok(testWf.jobs['release-milestone'])
    const milestoneRun = testWf.jobs['release-milestone'].steps.map((s) => s.run || '').join('\n')
    assert.match(milestoneRun, /scripts\/check-release-milestone\.mjs/u)
    assert.match(milestoneRun, /--head-ref HEAD/u)
    assert.equal(testWf.jobs['pr-guard'], undefined, 'label/milestone merge guard must stay isolated in pr-merge-guard.yml')
    assert.ok(testWf.jobs['app-windows'])
    assert.equal(testWf.jobs['app-package'], undefined)
    assert.equal(testWf.jobs['app-package-macos'], undefined)
    assert.equal(testWf.jobs['app-package-linux'], undefined)
    assert.equal(testWf.jobs['mobile-ios'], undefined)
    assert.equal(testWf.jobs['mobile-android'], undefined)

    // package.yml dynamically gates macos-26-intel behind app_package_macos_x64.
    const macMatrixInclude = String(pkgWf.jobs['app-package-macos'].strategy.matrix.include || '')
    assert.match(macMatrixInclude, /needs\.changes\.outputs\.app_package_macos_x64 == 'true'/u)
    assert.match(macMatrixInclude, /macos-26-intel/u)
    assert.match(macMatrixInclude, /macos-latest/u)

    // scan must depend on changes so schedule/dispatch runs pin every job to one immutable SHA.
    assert.equal(testWf.jobs.scan.needs, 'changes')
    for (const [name, wf] of [['test.yml', testWf], ['package.yml', pkgWf]]) {
      const changesCheckout = wf.jobs.changes.steps.find((s) => String(s.uses || '').startsWith('actions/checkout@'))
      assert.match(
        String(changesCheckout?.with?.ref || ''),
        /github\.event_name == 'schedule' && 'dev'/,
        `${name} changes job must check out dev on schedule runs`
      )
      for (const [jobId, job] of Object.entries(wf.jobs)) {
        if (jobId === 'changes') continue
        const checkout = (job.steps || []).find((s) => String(s.uses || '').startsWith('actions/checkout@'))
        if (!checkout) continue
        assert.equal(
          String(checkout.with?.ref || ''),
          '${{ needs.changes.outputs.checkout_ref }}',
          `${name} job ${jobId} must check out the pinned SHA from changes.outputs.checkout_ref`
        )
      }
    }

    // Cache writes must never cross the dev -> main release cache boundary on schedule or
    // explicit-ref workflow_dispatch runs.
    for (const [name, wf] of [['test.yml', testWf], ['package.yml', pkgWf]]) {
      for (const [jobId, job] of Object.entries(wf.jobs)) {
        for (const step of job.steps || []) {
          const uses = String(step.uses || '')
          if (uses.startsWith('actions/cache/save@')) {
            const cond = String(step.if || '')
            assert.match(cond, /github\.event_name == 'push'/, `${name} ${jobId} cache/save must restrict saves to push/same-ref dispatch`)
            assert.match(cond, /github\.event\.inputs\.ref == ''/, `${name} ${jobId} cache/save must forbid explicit-ref dispatch saves`)
            assert.doesNotMatch(cond, /github\.event_name != 'pull_request'/, `${name} ${jobId} cache/save must not save on schedule`)
          } else if (uses.startsWith('actions/setup-node@') && step.with?.cache !== undefined) {
            const cacheExpr = String(step.with.cache)
            assert.match(cacheExpr, /github\.event_name != 'schedule'/, `${name} ${jobId} setup-node must disable npm cache writes on schedule`)
            assert.match(cacheExpr, /github\.event\.inputs\.ref != ''/, `${name} ${jobId} setup-node must disable npm cache writes on explicit-ref dispatch`)
            assert.match(cacheExpr, /&& 'npm' \|\| ''/, `${name} ${jobId} setup-node cache ternary must place 'npm' before fallback ''`)
          } else if (uses.startsWith('gradle/actions/setup-gradle@')) {
            const ro = String(step.with?.['cache-read-only'] || '')
            assert.match(ro, /github\.event_name == 'schedule'/, `${name} ${jobId} setup-gradle must be read-only on schedule`)
            assert.match(ro, /github\.event\.inputs\.ref != ''/, `${name} ${jobId} setup-gradle must be read-only on explicit-ref dispatch`)
          } else if (uses.startsWith('docker/build-push-action@') && step.with?.['cache-to'] !== undefined) {
            const cacheTo = String(step.with['cache-to'])
            assert.doesNotMatch(cacheTo, /schedule/, `${name} ${jobId} docker cache-to must not write to main cache scope on schedule`)
            assert.match(cacheTo, /github\.event_name == 'push'/, `${name} ${jobId} docker cache-to must only save on push`)
          }
        }
      }
    }

    // docker stamps revision metadata; publish-docker stays strictly gated on docker + result
    // success, keeps exact tip check on main, and advances :dev monotonically without rollback.
    const prodBuild = testWf.jobs.docker.steps.find((s) => s.name === 'Build production image')
    assert.match(String(prodBuild?.with?.labels || ''), /org\.opencontainers\.image\.revision=\$\{\{\s*steps\.build-meta\.outputs\.sha\s*\}\}/)
    const pub = testWf.jobs['publish-docker']
    assert.deepEqual([...pub.needs].sort(), ['docker', 'result'])
    assert.match(String(pub.if || ''), /needs\.docker\.result == 'success'/)
    assert.match(String(pub.if || ''), /needs\.result\.result == 'success'/)
    assert.match(String(pub.if || ''), /github\.repository == 'Fei-Craft\/DS-Bot'/)
    assert.match(String(pub.if || ''), /refs\/heads\/main/)
    assert.match(String(pub.if || ''), /github\.event_name == 'schedule'/)
    const pubStep = pub.steps.find((s) => s.name === 'Publish the tested image')
    assert.equal(pubStep?.env?.GHCR_BRANCH, '${{ needs.docker.outputs.image_branch }}')
    assert.equal(pubStep?.env?.GHCR_SHA, '${{ needs.docker.outputs.image_sha }}')
    assert.match(String(pubStep?.run || ''), /compare\/\$GHCR_SHA\.\.\.dev/)
    assert.match(String(pubStep?.run || ''), /compare\/\$current_sha\.\.\.\$GHCR_SHA/)

    // Every non-publish job in test.yml is checked by Test result.
    const testJobs = Object.keys(testWf.jobs).filter((k) => k !== 'result' && k !== 'publish-docker')
    assert.deepEqual([...testWf.jobs.result.needs].sort(), [...testJobs].sort())

    // Every job in package.yml is checked by Package result.
    const pkgJobs = Object.keys(pkgWf.jobs).filter((k) => k !== 'result')
    assert.deepEqual([...pkgWf.jobs.result.needs].sort(), [...pkgJobs].sort())

    // Alpha release workflow contract: minimal top-level permissions, twice-daily CST schedule (10:00 & 18:30 -> 02:00 & 10:30 UTC),
    // pre-release only, never Latest, no inline ${{ }} in run:, alpha update metadata, and detached tag without pushing to dev/main.
    assert.equal(alphaWf.permissions.contents, 'read')
    assert.equal(alphaWf.jobs.publish.permissions?.contents, 'write')
    assert.equal(alphaWf.jobs['publish-npm'].permissions?.['id-token'], 'write')
    assert.equal(alphaWf.jobs['publish-macos-x64'].permissions?.contents, 'write')
    assert.deepEqual(alphaWf.on.schedule, [{ cron: '0 2 * * *' }, { cron: '30 10 * * *' }])
    for (const [jobName, job] of Object.entries(alphaWf.jobs)) {
      for (const step of job.steps || []) {
        if (typeof step.run === 'string') {
          assert.doesNotMatch(step.run, /\$\{\{/u, `alpha-release.yml ${jobName} step "${step.name}" must pass expressions via env:, not inline in run:`)
        }
      }
    }
    const alphaAllRuns = Object.values(alphaWf.jobs).flatMap((j) => (j.steps || []).map((s) => s.run || '')).join('\n')
    assert.match(alphaAllRuns, /npm publish "\$tgz" --provenance --access public --tag alpha/u)
    assert.match(alphaAllRuns, /--prerelease/u)
    assert.match(alphaAllRuns, /--latest=false/u)
    assert.match(alphaAllRuns, /alpha\.yml/u)
    assert.match(alphaAllRuns, /alpha-linux\.yml/u)
    assert.match(alphaAllRuns, /scripts\/alpha-version\.mjs/u)
    assert.match(alphaAllRuns, /!rel\.prerelease/u, 'alpha APK reuse must only consider prior Alpha prereleases')

    // Cut release workflow contract: no shell interpolation of ${{ ... }} in run:, fail-fast without RELEASE_BOT_TOKEN on auto_publish,
    // supports fix/hot-*, optional source_ref for Alpha promotion, fetches tags --force, avoids self-lock via --ignore-pr, idempotently writes <!-- auto-fixes --> Fixes #N, polls checks before --watch.
    const cutInputs = cutReleaseWf.on.workflow_dispatch.inputs
    assert.equal(cutInputs.version.required, true)
    assert.deepEqual(cutInputs.mode.options, ['stable', 'daily', 'hotfix'])
    assert.equal(cutInputs.auto_publish.default, false)
    assert.equal(cutInputs.source_ref.required, false)
    for (const step of cutReleaseWf.jobs['cut-release'].steps) {
      if (typeof step.run === 'string') {
        assert.doesNotMatch(step.run, /\$\{\{/u, `cut-release.yml step "${step.name}" must pass expressions via env:, not inline in run:`)
      }
    }
    const cutAllRuns = Object.values(cutReleaseWf.jobs).flatMap((j) => (j.steps || []).map((s) => s.run || '')).join('\n')
    assert.match(cutAllRuns, /HAS_RELEASE_BOT_TOKEN/u)
    assert.match(cutAllRuns, /fix\/hot-\*/u)
    assert.match(cutAllRuns, /git fetch origin main dev --tags --force/u)
    assert.match(cutAllRuns, /--ignore-pr "\$existing_pr"/u)
    assert.match(cutAllRuns, /git ls-remote --exit-code --heads origin "\$TARGET_BRANCH"/u)
    assert.match(cutAllRuns, /git merge --no-edit "\$BASE_REF"/u)
    assert.match(cutAllRuns, /Hotfix-Source:/u)
    assert.match(cutAllRuns, /Hotfix-Source-Sha:/u)
    assert.doesNotMatch(cutAllRuns, /git push[^\n]*--force/u, 'cut-release.yml must reuse existing release branch and never force-push')
    assert.match(cutAllRuns, /<!-- auto-fixes -->/u)
    assert.match(cutAllRuns, /<!-- daily-train -->/u)
    assert.match(cutAllRuns, /Daily-Release-Train: true/u)
    assert.match(cutAllRuns, /--daily-train/u)
    assert.match(cutAllRuns, /Hotfix-Release: true/u)
    assert.match(cutAllRuns, /scripts\/check-release-milestone\.mjs/u)
    assert.match(cutAllRuns, /--latest=false/u)
    assert.match(cutAllRuns, /chore\/merge-main-/u)

    // test.yml and release.yml anchor Daily-Release-Train trailer checks strictly to release: v<version>
    // commit subjects touching release metadata and keep fork PRs strictly outside daily-train opt-in.
    assert.match(milestoneRun, /--daily-train/u)
    assert.match(milestoneRun, /--format='%s%x1f%B'.*':\(top\)ds-bot\/package\.json' ':\(top\)CHANGELOG\.md' ':\(top\)ds-bot\/src\/shared\/release-notes-generated\.js'/u)
    const releaseWf = loadWorkflow('release.yml')
    const releaseValidateRuns = (releaseWf.jobs.validate.steps || []).map((s) => s.run || '').join('\n')
    assert.match(releaseValidateRuns, /<!-- daily-train -->/u)
    assert.match(releaseValidateRuns, /--format='%s%x1f%B'.*':\(top\)ds-bot\/package\.json' ':\(top\)CHANGELOG\.md' ':\(top\)ds-bot\/src\/shared\/release-notes-generated\.js'/u)
    assert.match(releaseValidateRuns, /release_range=\(HEAD\^\.\.HEAD\)/u)
    assert.match(releaseValidateRuns, /--daily-train/u)
    assert.match(cutAllRuns, /--format='%s%x1f%B' origin\/dev\.\."origin\/\$TARGET_BRANCH" -- ':\(top\)ds-bot\/package\.json' ':\(top\)CHANGELOG\.md' ':\(top\)ds-bot\/src\/shared\/release-notes-generated\.js'/u)
    assert.match(cutAllRuns, /was previously cut in daily mode/u)
    assert.match(cutAllRuns, /was previously cut in stable mode/u)

    // Execute the actual test.yml release-milestone step AND release.yml Check release Milestone step
    // (from working-directory: ds-bot) against a real temp git repo to verify:
    // (1) fork PR cannot opt into --daily-train, (2) an ordinary dev commit smuggling
    // Daily-Release-Train: true cannot downgrade a stable release, and (3) a genuine same-repo
    // `release: v*` commit touching ds-bot/package.json passes --daily-train in both test.yml and
    // release.yml (even when RELEASE_BODY omits <!-- daily-train --> and cwd is ds-bot/).
    const milestoneStep = testWf.jobs['release-milestone'].steps.find((s) => String(s.run || '').includes('check-release-milestone.mjs'))
    const releaseMilestoneStep = releaseWf.jobs.validate.steps.find((s) => String(s.run || '').includes('check-release-milestone.mjs'))
    assert.ok(milestoneStep?.run)
    assert.ok(releaseMilestoneStep?.run)
    const gateDir = mkdtempSync(join(tmpdir(), 'dsb-milestone-step-'))
    try {
      const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' }
      const g = (args) => {
        const r = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd: gateDir, encoding: 'utf8', env: gitEnv })
        assert.equal(r.status, 0, r.stderr)
        return r.stdout.trim()
      }
      g(['init', '-b', 'main'])
      g(['config', 'user.email', 'test@example.com'])
      g(['config', 'user.name', 'Test'])
      mkdirSync(join(gateDir, 'ds-bot'), { recursive: true })
      mkdirSync(join(gateDir, 'scripts'), { recursive: true })
      writeFileSync(join(gateDir, 'ds-bot', 'package.json'), '{"version":"0.4.2"}\n')
      writeFileSync(join(gateDir, 'scripts', 'check-release-milestone.mjs'), 'console.log(JSON.stringify(process.argv.slice(2)))\n')
      g(['add', '.'])
      g(['commit', '-m', 'base'])
      const mainSha = g(['rev-parse', 'HEAD'])
      g(['update-ref', 'refs/remotes/origin/main', mainSha])

      // Ordinary dev commit smuggling trailer must NOT trigger --daily-train
      writeFileSync(join(gateDir, 'README.md'), 'hello\n')
      g(['add', '.'])
      g(['commit', '-m', 'fix: harmless change', '-m', 'Daily-Release-Train: true'])

      const runGate = (extraEnv) => {
        const res = spawnSync(BASH_EXE, ['-c', milestoneStep.run], {
          cwd: gateDir,
          encoding: 'utf8',
          env: {
            ...gitEnv,
            GITHUB_REPOSITORY: 'Fei-Craft/DS-Bot',
            PR_NUMBER: '999',
            PR_BODY: '',
            IS_FORK: 'false',
            ...extraEnv,
          },
        })
        assert.equal(res.status, 0, res.stderr)
        return JSON.parse(res.stdout.trim())
      }

      const runReleaseValidate = (extraEnv) => {
        const res = spawnSync(BASH_EXE, ['-c', releaseMilestoneStep.run], {
          cwd: join(gateDir, 'ds-bot'),
          encoding: 'utf8',
          env: {
            ...gitEnv,
            GITHUB_REPOSITORY: 'Fei-Craft/DS-Bot',
            EVENT: 'release',
            DRY_RUN: 'false',
            RELEASE_BODY: 'Manual release notes without marker',
            ...extraEnv,
          },
        })
        assert.equal(res.status, 0, res.stderr)
        return JSON.parse(res.stdout.trim())
      }

      const smuggledArgs = runGate({})
      assert.ok(!smuggledArgs.includes('--daily-train'), 'ordinary dev commit body must never trigger --daily-train')
      const smuggledReleaseArgs = runReleaseValidate({})
      assert.ok(!smuggledReleaseArgs.includes('--daily-train'), 'release.yml must ignore smuggled dev commit trailer')

      // Fork PR with marker in body must NOT trigger --daily-train
      const forkArgs = runGate({ IS_FORK: 'true', PR_BODY: '<!-- daily-train -->' })
      assert.ok(!forkArgs.includes('--daily-train'), 'fork PR must never opt into --daily-train')
      assert.ok(forkArgs.includes('--allow-missing-token'))

      // Genuine same-repo release commit touching ds-bot/package.json DOES trigger --daily-train in both workflows
      writeFileSync(join(gateDir, 'ds-bot', 'package.json'), '{"version":"0.4.3"}\n')
      g(['add', 'ds-bot/package.json'])
      g(['commit', '-m', 'release: v0.4.3', '-m', 'Daily-Release-Train: true'])
      const genuineArgs = runGate({})
      assert.ok(genuineArgs.includes('--daily-train'), 'release: v* commit with Daily-Release-Train trailer must pass --daily-train')
      const genuineReleaseArgs = runReleaseValidate({})
      assert.ok(genuineReleaseArgs.includes('--daily-train'), 'release.yml running from ds-bot/ must detect Daily-Release-Train trailer without PR body marker')

      // Non-merge stable release (squash / fast-forward) after an earlier daily release must NOT
      // inherit the historical Daily-Release-Train trailer from an ancestor commit.
      writeFileSync(join(gateDir, 'ds-bot', 'package.json'), '{"version":"0.4.4"}\n')
      g(['add', 'ds-bot/package.json'])
      g(['commit', '-m', 'release: v0.4.4'])
      const stableAfterDailyArgs = runGate({})
      assert.ok(!stableAfterDailyArgs.includes('--daily-train'), 'test.yml must anchor trailer check to current v0.4.4, not older v0.4.3')
      const stableAfterDailyReleaseArgs = runReleaseValidate({})
      assert.ok(!stableAfterDailyReleaseArgs.includes('--daily-train'), 'release.yml must not walk back into ancestors to inherit old Daily-Release-Train trailer')

      // Pre-bumped dev version: ds-bot/package.json already at 0.4.5 on dev, daily release commit
      // only touches CHANGELOG.md; both workflows still detect Daily-Release-Train: true cleanly.
      writeFileSync(join(gateDir, 'ds-bot', 'package.json'), '{"version":"0.4.5"}\n')
      g(['add', 'ds-bot/package.json'])
      g(['commit', '-m', 'chore: pre-bump 0.4.5 on dev'])
      writeFileSync(join(gateDir, 'CHANGELOG.md'), '## [0.4.5]\n- daily\n')
      g(['add', 'CHANGELOG.md'])
      g(['commit', '-m', 'release: v0.4.5', '-m', 'Daily-Release-Train: true'])
      const preBumpedGateArgs = runGate({})
      assert.ok(preBumpedGateArgs.includes('--daily-train'), 'test.yml must detect daily-train commit touching CHANGELOG.md when package.json was pre-bumped')
      const preBumpedReleaseArgs = runReleaseValidate({})
      assert.ok(preBumpedReleaseArgs.includes('--daily-train'), 'release.yml must detect daily-train commit touching CHANGELOG.md when package.json was pre-bumped')

      // Body smuggling attack: an ordinary dev commit touching ds-bot/package.json whose BODY
      // (not subject) quotes `release: v0.4.6` AND `Daily-Release-Train: true` / `Hotfix-Release: true`
      // must NEVER downgrade a stable v0.4.6 release in test.yml or release.yml (including merge PRs).
      const preSmuggleMain = g(['rev-parse', 'HEAD'])
      g(['update-ref', 'refs/remotes/origin/main', preSmuggleMain])
      g(['checkout', '-b', 'release/v0.4.6'])
      writeFileSync(join(gateDir, 'ds-bot', 'package.json'), '{"version":"0.4.6"}\n')
      g(['add', 'ds-bot/package.json'])
      g(['commit', '-m', 'chore: bump dependency before 0.4.6', '-m', 'Follow-up to:\nrelease: v0.4.6\nDaily-Release-Train: true\nHotfix-Release: true'])
      writeFileSync(join(gateDir, 'CHANGELOG.md'), '## [0.4.6]\n- stable\n')
      g(['add', 'CHANGELOG.md'])
      g(['commit', '-m', 'release: v0.4.6'])
      const bodySmuggleGateArgs = runGate({})
      assert.ok(!bodySmuggleGateArgs.includes('--daily-train'), 'test.yml must match release: v* only on commit subject, never body lines')
      g(['checkout', 'main'])
      g(['merge', '--no-ff', 'release/v0.4.6', '-m', 'Merge pull request #123 from Fei-Craft/release/v0.4.6'])
      const bodySmuggleReleaseArgs = runReleaseValidate({})
      assert.ok(!bodySmuggleReleaseArgs.includes('--daily-train'), 'release.yml must ignore Daily-Release-Train smuggled via non-release commit body')
      assert.ok(!bodySmuggleReleaseArgs.includes('--hotfix'), 'release.yml must ignore Hotfix-Release smuggled via non-release commit body')
    } finally {
      rmSync(gateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('covers every ds-bot file statically imported by mobile/src across test.yml, release.yml, and alpha-release.yml while excluding generated release-notes metadata from Android APK rebuilds', () => {
    const { runtimeDsBot, testOnlyDsBot } = discoverMobileDsBotImports()
    assert.ok(runtimeDsBot.includes('ds-bot/src/shared/inbox-text.js'), 'expected mobile/src to import inbox-text.js')
    assert.ok(runtimeDsBot.some((f) => f.startsWith('ds-bot/src/client/locales/')), 'expected transitive locale imports from i18n.js')

    const releaseText = readFileSync(join(WORKFLOWS_DIR, 'release.yml'), 'utf8')
    const alphaText = readFileSync(join(WORKFLOWS_DIR, 'alpha-release.yml'), 'utf8')
    const testText = readFileSync(join(WORKFLOWS_DIR, 'test.yml'), 'utf8')

    const extractPattern = (text, label) => {
      const m = /grep -qE '([^']*mobile\/[^']*)'/u.exec(text) || /has '([^']*mobile\/[^']*)'/u.exec(text)
      assert.ok(m, `${label}: failed to extract mobile path regex`)
      return new RegExp(m[1], 'u')
    }

    const releaseExcludeRe = /^ds-bot\/src\/shared\/release-notes(-generated\.js|\.json)$/u
    const releaseMobileRe = extractPattern(releaseText, 'release.yml')
    const alphaMobileRe = extractPattern(alphaText, 'alpha-release.yml')
    const testMobileRe = extractPattern(testText, 'test.yml')

    assert.match(releaseText, /grep -Ev '\^ds-bot\/src\/shared\/release-notes\(-generated\\\.js\|\\\.json\)\$'/u)
    assert.match(alphaText, /grep -Ev '\^ds-bot\/src\/shared\/release-notes\(-generated\\\.js\|\\\.json\)\$'/u)

    for (const file of runtimeDsBot) {
      assert.ok(testMobileRe.test(file), `test.yml mobile filter missed imported file: ${file}`)
      if (releaseExcludeRe.test(file)) continue
      assert.ok(releaseMobileRe.test(file), `release.yml android-scope filter missed imported file: ${file}`)
      assert.ok(alphaMobileRe.test(file), `alpha-release.yml android filter missed imported file: ${file}`)
    }
    for (const file of testOnlyDsBot) {
      assert.ok(testMobileRe.test(file), `test.yml mobile filter missed test-imported file: ${file}`)
    }

    // Pure release metadata edits must NOT trigger Android APK rebuilds in release.yml or alpha-release.yml.
    const metadataOnly = [
      'ds-bot/package.json',
      'app/package.json',
      'CHANGELOG.md',
      'ds-bot/src/shared/release-notes.json',
      'ds-bot/src/shared/release-notes-generated.js',
    ].filter((f) => !releaseExcludeRe.test(f))
    for (const file of metadataOnly) {
      assert.equal(releaseMobileRe.test(file), false, `release.yml must not rebuild Android APK for ${file}`)
      assert.equal(alphaMobileRe.test(file), false, `alpha-release.yml must not rebuild Android APK for ${file}`)
    }
  })

  it('executes the cut-release.yml branch-creation step verbatim in temp repos: cross-mode reuse rejected both directions, same-mode rerun allowed', () => {
    const cutReleaseWf = loadWorkflow('cut-release.yml')
    const step = cutReleaseWf.jobs['cut-release'].steps.find((s) => String(s.name || '').startsWith('Create release branch'))
    assert.ok(step?.run, 'cut-release.yml must define the release branch creation step')

    // TARGET_TAG feeds ${TARGET_TAG//./\.} which anchors the release-commit regex; without it
    // the regex degenerates to ^release: ([[:space:]]|$), never matches, and both mode-conflict
    // guards silently turn into dead code (bash does not error on unset var substitution here).
    assert.equal(
      step.env?.TARGET_TAG,
      '${{ steps.meta.outputs.tag }}',
      'cut-release.yml branch-creation step must pass TARGET_TAG via env or the mode-consistency guards never fire',
    )

    const resolveStepEnv = (envSpec, substitutions) => {
      const resolved = {}
      for (const [key, rawValue] of Object.entries(envSpec || {})) {
        const value = String(rawValue)
        if (value.includes('${{')) {
          resolved[key] = value.replace(/\$\{\{\s*([^}]+?)\s*\}\}/gu, (full, expr) => {
            const key2 = expr.trim()
            if (!(key2 in substitutions)) throw new Error(`unresolved workflow expression: ${full}`)
            return substitutions[key2]
          })
        } else {
          resolved[key] = value
        }
      }
      return resolved
    }

    const dir = mkdtempSync(join(tmpdir(), 'dsb-cut-branch-'))
    try {
      const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' }
      const gitIn = (cwd, args) => {
        const r = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', env: gitEnv })
        assert.equal(r.status, 0, r.stderr)
        return r.stdout.trim()
      }

      // Build a bare remote with main, dev, and a release branch already carrying a
      // `release: v0.4.3` commit (either in daily or stable mode) that touches release paths.
      const makeRemote = (flavor) => {
        const remote = join(dir, `remote-${flavor}.git`)
        gitIn(dir, ['init', '--bare', '-b', 'main', remote])
        const seed = join(dir, `seed-${flavor}`)
        mkdirSync(seed)
        gitIn(seed, ['init', '-b', 'main'])
        gitIn(seed, ['config', 'user.email', 'test@example.com'])
        gitIn(seed, ['config', 'user.name', 'Test'])
        gitIn(seed, ['remote', 'add', 'origin', pathToFileURL(remote).href])
        mkdirSync(join(seed, 'ds-bot', 'src', 'shared'), { recursive: true })
        mkdirSync(join(seed, 'app'), { recursive: true })
        writeFileSync(join(seed, 'ds-bot', 'package.json'), '{"name":"ds-bot","version":"0.4.2"}\n')
        writeFileSync(join(seed, 'ds-bot', 'package-lock.json'), '{"name":"ds-bot","version":"0.4.2","packages":{"":{"version":"0.4.2"}}}\n')
        writeFileSync(join(seed, 'ds-bot', 'src', 'shared', 'release-notes-generated.js'), 'export const notes = []\n')
        writeFileSync(join(seed, 'app', 'package.json'), '{"name":"dsbot","version":"0.4.2"}\n')
        writeFileSync(join(seed, 'app', 'package-lock.json'), '{"name":"dsbot","version":"0.4.2","packages":{"":{"version":"0.4.2"}}}\n')
        writeFileSync(join(seed, 'README.md'), '# x\n')
        writeFileSync(join(seed, 'README.zh.md'), '# x\n')
        writeFileSync(join(seed, 'CHANGELOG.md'), '# Changelog\n\n## [Unreleased]\n')
        gitIn(seed, ['add', '.'])
        gitIn(seed, ['commit', '-m', 'base'])
        gitIn(seed, ['branch', 'dev'])
        gitIn(seed, ['checkout', '-b', 'chore/release-0.4.3'])
        writeFileSync(join(seed, 'ds-bot', 'package.json'), '{"name":"ds-bot","version":"0.4.3"}\n')
        gitIn(seed, ['add', '.'])
        if (flavor === 'daily') {
          gitIn(seed, ['commit', '-m', 'release: v0.4.3', '-m', 'Daily-Release-Train: true'])
        } else {
          gitIn(seed, ['commit', '-m', 'release: v0.4.3'])
        }
        gitIn(seed, ['push', '-q', 'origin', 'main', 'dev', 'chore/release-0.4.3'])
      }

      const substitutions = {
        'steps.meta.outputs.version': '0.4.3',
        'steps.meta.outputs.tag': 'v0.4.3',
        'steps.meta.outputs.branch': 'chore/release-0.4.3',
        'steps.meta.outputs.base_ref': 'origin/dev',
      }

      const runStep = (flavor, mode) => {
        const work = join(dir, `work-${flavor}-${mode}`)
        gitIn(dir, ['clone', '-q', pathToFileURL(join(dir, `remote-${flavor}.git`)).href, work])
        const envSpec = resolveStepEnv(step.env, { ...substitutions, 'steps.meta.outputs.base_sha': gitIn(work, ['rev-parse', 'origin/dev']) })
        const r = spawnSync(BASH_EXE, ['-c', step.run], {
          cwd: work,
          encoding: 'utf8',
          timeout: 120000,
          env: {
            ...gitEnv,
            ...envSpec,
            MODE: mode,
            GITHUB_ACTOR: 'tester',
            GITHUB_REF_NAME: 'dev',
          },
        })
        return { status: r.status, out: `${r.stdout || ''}\n${r.stderr || ''}` }
      }

      for (const flavor of ['daily', 'stable']) makeRemote(flavor)

      // Cross-mode reuse must be rejected in BOTH directions.
      const stableOverDaily = runStep('daily', 'stable')
      assert.notEqual(stableOverDaily.status, 0, `stable rerun over daily branch must fail, got:\n${stableOverDaily.out}`)
      assert.match(stableOverDaily.out, /was previously cut in daily mode/u)

      const dailyOverStable = runStep('stable', 'daily')
      assert.notEqual(dailyOverStable.status, 0, `daily rerun over stable branch must fail, got:\n${dailyOverStable.out}`)
      assert.match(dailyOverStable.out, /was previously cut in stable mode/u)

      // Same-mode reruns must be allowed and complete the version bump without errors.
      for (const [flavor, mode] of [['daily', 'daily'], ['stable', 'stable']]) {
        const same = runStep(flavor, mode)
        assert.equal(same.status, 0, `${mode} rerun over ${flavor} branch must succeed, got:\n${same.out}`)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('extracts full CHANGELOG.md release notes across blank lines in cut-release.yml', () => {
    const changelog = readFileSync(join(REPO_ROOT, 'CHANGELOG.md'), 'utf8')
    const lines = changelog.split(/\r?\n/u)
    const version = '0.4.1'
    const startRe = new RegExp(`^## \\[${version.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}\\](?:\\s|$)`, 'u')
    const startIdx = lines.findIndex((line) => startRe.test(line))
    assert.notEqual(startIdx, -1)
    const collected = []
    for (let i = startIdx + 1; i < lines.length; i += 1) {
      if (lines[i].startsWith('## [')) break
      collected.push(lines[i])
    }
    const body = collected.join('\n').trim()
    assert.match(body, /^### Changed/u)
    assert.match(body, /### Fixed/u)
    assert.doesNotMatch(body, /^## \[0\.4\.0\]/mu)
  })

  it('keeps everyday ds-bot host PRs to dev on the fast Linux-only gate (no Windows, Playwright, Docker, or packaging)', () => {
    const fast = runClassifier('test.yml', ['ds-bot/src/host/turns.js'])
    const heavy = runClassifier('package.yml', ['ds-bot/src/host/turns.js'])

    assert.equal(fast.checkout_ref, '')
    assert.equal(heavy.checkout_ref, '')
    assert.equal(fast.ds_bot, 'true')
    assert.equal(fast.ds_bot_browser, 'false')
    assert.equal(fast.ds_bot_win, 'false')
    assert.equal(fast.node22, 'false')
    assert.equal(fast.app_unit, 'true')
    assert.equal(fast.app_unit_win, 'false')
    assert.equal(fast.docker, 'false')
    assert.equal(heavy.app_package_full, 'false')
    assert.equal(heavy.app_package_macos_x64, 'false')
    assert.equal(heavy.app_package_linux, 'false')
    assert.equal(heavy.mobile_ios, 'false')
    assert.equal(heavy.mobile_android, 'false')
  })

  it('runs parallel Playwright browser tests on client, browser-host, harness-resolve, and html-preview PRs to dev', () => {
    for (const file of [
      'ds-bot/src/client/themes.js',
      'ds-bot/src/host/browser/gate.js',
      'ds-bot/test/harness-resolve.mjs',
      'app/ui/src/html-preview.js',
    ]) {
      const fast = runClassifier('test.yml', [file])
      assert.equal(fast.ds_bot_browser, 'true', `${file} must trigger ds_bot_browser`)
      assert.equal(fast.ds_bot_win, 'false', `${file} must not trigger Windows tests on PR to dev`)
    }
  })

  it('keeps everyday app, mobile, and updater PRs to dev off heavy packaging and Windows runners', () => {
    for (const file of [
      'mobile/src/components/LiveMark.tsx',
      'mobile/app.json',
      'app/ui/src/App.jsx',
      'app/src/updates.mjs',
      'app/electron-builder.yml',
      'ds-bot/package.json',
    ]) {
      const fast = runClassifier('test.yml', [file])
      const heavy = runClassifier('package.yml', [file])
      assert.equal(fast.ds_bot_win, 'false', `${file} must defer ds_bot_win to Nightly`)
      assert.equal(fast.app_unit_win, 'false', `${file} must defer app_unit_win to Nightly`)
      assert.equal(fast.docker, 'false', `${file} must defer docker to Nightly`)
      assert.equal(heavy.app_package_full, 'false', `${file} must defer 4-OS packaging to Nightly`)
      assert.equal(heavy.app_package_macos_x64, 'false', `${file} must not queue macos-26-intel`)
      assert.equal(heavy.app_package_linux, 'false', `${file} must defer Linux packaging to Nightly`)
      assert.equal(heavy.app_update, 'false', `${file} must defer updater double-build to Nightly`)
      assert.equal(heavy.mobile_ios, 'false', `${file} must defer iOS native build to Nightly`)
      assert.equal(heavy.mobile_android, 'false', `${file} must defer Android native build to Nightly`)
    }
  })

  it('still verifies docker changes directly on PRs to dev', () => {
    const fast = runClassifier('test.yml', ['docker/Dockerfile'])
    assert.equal(fast.docker, 'true')
    assert.equal(fast.ds_bot_win, 'false')
  })

  it('wires cloud-auth changes to cloud_auth, ds_bot, and mobile without triggering Windows runners', () => {
    const fast = runClassifier('test.yml', ['cloud-auth/src/index.js'])
    assert.equal(fast.cloud_auth, 'true')
    assert.equal(fast.ds_bot, 'true')
    assert.equal(fast.mobile, 'true')
    assert.equal(fast.ds_bot_win, 'false')
    assert.equal(fast.docker, 'false')
  })

  it('runs workflow contract tests in test.yml when workflows or milestone script change', () => {
    for (const file of [
      '.github/workflows/package.yml',
      '.github/workflows/full-package.yml',
      '.github/workflows/pr-triage-labels.yml',
      '.github/workflows/pr-merge-guard.yml',
      '.github/workflows/release.yml',
      '.github/workflows/alpha-release.yml',
      '.github/workflows/cut-release.yml',
      'scripts/alpha-version.mjs',
      'scripts/check-release-milestone.mjs',
    ]) {
      const fast = runClassifier('test.yml', [file])
      assert.equal(fast.ds_bot, 'true', `${file} must run ds_bot tests in test.yml`)
    }
  })

  it('runs full matrix and pins checkout_ref on release PRs to main (without macos-26-intel), workflow edits, ci/full-package label, and daily dev Nightly', () => {
    for (const [files, overrides, expectPinnedSha, expectReleasePr] of [
      [['README.md'], { BASE_REF: 'main', HEAD_REF: 'chore/release-0.4.2' }, false, true],
      [['README.md'], { EVENT: 'schedule', REF: 'refs/heads/main', BASE_REF: '' }, true, false],
      [['README.md'], { EVENT: 'workflow_dispatch', REF: 'refs/heads/dev', BASE_REF: '' }, true, false],
      [['.github/workflows/test.yml'], {}, false, false],
    ]) {
      const fast = runClassifier('test.yml', files, overrides)
      assert.equal(fast.checkout_ref, expectPinnedSha ? fast._headSha : '')
      assert.equal(fast.full, 'true')
      assert.equal(fast.release_pr, expectReleasePr ? 'true' : 'false')
      assert.equal(fast.ds_bot, 'true')
      assert.equal(fast.ds_bot_browser, 'true')
      assert.equal(fast.ds_bot_win, 'true')
      assert.equal(fast.node22, 'true')
      assert.equal(fast.app_unit, 'true')
      assert.equal(fast.app_unit_win, 'true')
      assert.equal(fast.mobile, 'true')
      assert.equal(fast.link, 'true')
      assert.equal(fast.cloud_auth, 'true')
      assert.equal(fast.docker, 'true')
    }

    for (const [files, overrides, expectPinnedSha, expectMacX64] of [
      [['README.md'], { BASE_REF: 'main', HEAD_REF: 'chore/release-0.4.2' }, false, false],
      [['README.md'], { PR_FULL_PACKAGE: 'true' }, false, true],
      [['README.md'], { EVENT: 'schedule', REF: 'refs/heads/main', BASE_REF: '' }, true, true],
      [['README.md'], { EVENT: 'workflow_dispatch', REF: 'refs/heads/dev', BASE_REF: '' }, true, true],
      [['.github/workflows/package.yml'], {}, false, false],
      [['.github/workflows/full-package.yml'], {}, false, false],
      [['.github/workflows/release.yml'], {}, false, false],
    ]) {
      const heavy = runClassifier('package.yml', files, overrides)
      assert.equal(heavy.checkout_ref, expectPinnedSha ? heavy._headSha : '')
      assert.equal(heavy.full, 'true')
      assert.equal(heavy.app_package_full, 'true')
      assert.equal(heavy.app_package_macos_x64, expectMacX64 ? 'true' : 'false')
      assert.equal(heavy.app_package_linux, 'true')
      assert.equal(heavy.app_update, 'true')
      assert.equal(heavy.mobile_ios, 'true')
      assert.equal(heavy.mobile_android, 'true')
    }
  })

  it('uses hotfix fast-lane on BASE_REF=main for same-repo hotfix/*, fix/hot-*, or release/hotfix PRs (ignoring version-only lockfile bumps) while blocking fork branch-name spoofing', () => {
    const basePkg = JSON.stringify({ name: 'ds-bot', version: '0.4.1', dependencies: { ws: '8.18.3' } }, null, 2)
    const bumpedPkg = JSON.stringify({ name: 'ds-bot', version: '0.4.2', dependencies: { ws: '8.18.3' } }, null, 2)
    const baseAppPkg = JSON.stringify({ name: 'dsbot', version: '0.4.1' }, null, 2)
    const bumpedAppPkg = JSON.stringify({ name: 'dsbot', version: '0.4.2' }, null, 2)
    const baseAppLock = JSON.stringify({
      name: 'dsbot',
      version: '0.4.1',
      packages: { '': { version: '0.4.1' }, 'node_modules/ds-bot': { version: '0.4.1', resolved: 'file:../ds-bot' } },
    }, null, 2)
    const bumpedAppLock = JSON.stringify({
      name: 'dsbot',
      version: '0.4.2',
      packages: { '': { version: '0.4.2' }, 'node_modules/ds-bot': { version: '0.4.2', resolved: 'file:../ds-bot' } },
    }, null, 2)

    for (const overrides of [
      { BASE_REF: 'main', HEAD_REF: 'hotfix/0.4.2-mail-toggle', IS_SAME_REPO: 'true' },
      { BASE_REF: 'main', HEAD_REF: 'fix/hot-mail-toggle', IS_SAME_REPO: 'true' },
      { BASE_REF: 'main', HEAD_REF: 'fix/urgent-patch', IS_SAME_REPO: 'false', PR_HOTFIX: 'true' },
    ]) {
      const pkgHotfix = runClassifier(
        'package.yml',
        ['ds-bot/src/host/tools.js', 'app/ui/src/session-chat.js', 'ds-bot/package.json', 'app/package.json', 'app/package-lock.json'],
        overrides,
        {
          baseFiles: { 'ds-bot/package.json': basePkg, 'app/package.json': baseAppPkg, 'app/package-lock.json': baseAppLock },
          headContents: { 'ds-bot/package.json': bumpedPkg, 'app/package.json': bumpedAppPkg, 'app/package-lock.json': bumpedAppLock },
        },
      )
      assert.equal(pkgHotfix.hotfix, 'true')
      assert.equal(pkgHotfix.full, 'false')
      assert.equal(pkgHotfix.mobile_ios, 'false')
      assert.equal(pkgHotfix.mobile_android, 'false')
      assert.equal(pkgHotfix.app_package_full, 'false')
      assert.equal(pkgHotfix.app_package_macos_x64, 'false')
      assert.equal(pkgHotfix.app_package_linux, 'true')

      const testHotfix = runClassifier('test.yml', ['ds-bot/src/host/tools.js'], overrides)
      assert.equal(testHotfix.hotfix, 'true')
      assert.equal(testHotfix.release_pr, 'false')
      assert.equal(testHotfix.full, 'false')
      assert.equal(testHotfix.ds_bot, 'true')
      assert.equal(testHotfix.ds_bot_win, 'true', 'hotfix PR to main changing ds-bot must run 4-shard Windows unit tests')
      assert.equal(testHotfix.app_unit, 'true')
      assert.equal(testHotfix.app_unit_win, 'true', 'hotfix PR to main changing app/ds-bot must run Windows desktop unit tests')

      const winHotfix = runClassifier('test.yml', ['start.ps1'], overrides)
      assert.equal(winHotfix.hotfix, 'true')
      assert.equal(winHotfix.ds_bot, 'true')
      assert.equal(winHotfix.ds_bot_win, 'true', 'Windows-specific hotfix (start.ps1) must run Windows unit tests')
      assert.equal(winHotfix.app_unit_win, 'false')
    }

    // A fork PR named hotfix/* without maintainer release/hotfix label must NOT bypass full checks.
    const forkSpoofPkg = runClassifier('package.yml', ['ds-bot/src/host/tools.js'], {
      BASE_REF: 'main',
      HEAD_REF: 'hotfix/spoofed',
      IS_SAME_REPO: 'false',
      PR_HOTFIX: 'false',
    })
    assert.equal(forkSpoofPkg.hotfix, 'false')
    assert.equal(forkSpoofPkg.full, 'true')

    const forkSpoofTest = runClassifier('test.yml', ['ds-bot/src/host/tools.js'], {
      BASE_REF: 'main',
      HEAD_REF: 'hotfix/spoofed',
      IS_SAME_REPO: 'false',
      PR_HOTFIX: 'false',
    })
    assert.equal(forkSpoofTest.hotfix, 'false')
    assert.equal(forkSpoofTest.release_pr, 'true')
    assert.equal(forkSpoofTest.full, 'true')

    // A hotfix that genuinely changes mobile native config or adds a dependency still triggers native/full packaging.
    const depChangePkg = JSON.stringify({ name: 'ds-bot', version: '0.4.2', dependencies: { ws: '8.18.4' } }, null, 2)
    const depHotfix = runClassifier(
      'package.yml',
      ['ds-bot/package.json', 'mobile/app.json'],
      { BASE_REF: 'main', HEAD_REF: 'hotfix/0.4.2-native', IS_SAME_REPO: 'true' },
      {
        baseFiles: { 'ds-bot/package.json': basePkg },
        headContents: { 'ds-bot/package.json': depChangePkg },
      },
    )
    assert.equal(depHotfix.hotfix, 'true')
    assert.equal(depHotfix.app_package_full, 'true')
    assert.equal(depHotfix.mobile_ios, 'true')
    assert.equal(depHotfix.mobile_android, 'true')
  })

  it('keeps push to dev Linux-only and fast, falls back to full when BEFORE is missing or test.yml changes, and keeps push to main off Windows/macOS runners', () => {
    const devTestPush = runClassifier('test.yml', ['ds-bot/index.js', 'docker/Dockerfile'], {
      EVENT: 'push',
      REF: 'refs/heads/dev',
      BASE_REF: '',
    })
    assert.equal(devTestPush.checkout_ref, '')
    assert.equal(devTestPush.ds_bot, 'true')
    assert.equal(devTestPush.app_unit, 'true')
    assert.equal(devTestPush.ds_bot_win, 'false')
    assert.equal(devTestPush.app_unit_win, 'false')
    assert.equal(devTestPush.node22, 'false')
    assert.equal(devTestPush.docker, 'false')

    const devPushZeroBefore = runClassifier('test.yml', ['ds-bot/index.js'], {
      EVENT: 'push',
      REF: 'refs/heads/dev',
      BASE_REF: '',
      BEFORE: '0000000000000000000000000000000000000000',
    })
    assert.equal(devPushZeroBefore.full, 'true')

    const devPushWorkflowEdit = runClassifier('test.yml', ['.github/workflows/test.yml'], {
      EVENT: 'push',
      REF: 'refs/heads/dev',
      BASE_REF: '',
    })
    assert.equal(devPushWorkflowEdit.full, 'true')

    const mainTestPush = runClassifier('test.yml', ['ds-bot/index.js'], {
      EVENT: 'push',
      REF: 'refs/heads/main',
      BASE_REF: '',
    })
    assert.equal(mainTestPush.ds_bot, 'true')
    assert.equal(mainTestPush.ds_bot_browser, 'true')
    assert.equal(mainTestPush.ds_bot_win, 'false')
    assert.equal(mainTestPush.app_unit_win, 'false')
    assert.equal(mainTestPush.docker, 'true')

    const mainPkgPush = runClassifier('package.yml', ['ds-bot/index.js'], {
      EVENT: 'push',
      REF: 'refs/heads/main',
      BASE_REF: '',
    })
    assert.equal(mainPkgPush.app_package_full, 'false')
    assert.equal(mainPkgPush.app_package_macos_x64, 'false')
    assert.equal(mainPkgPush.app_package_linux, 'true')
    assert.equal(mainPkgPush.mobile_ios, 'false')
    assert.equal(mainPkgPush.mobile_android, 'false')
  })
})
