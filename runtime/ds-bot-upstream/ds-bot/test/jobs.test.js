import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { LocalJobRegistry } from '@deepseek-ai/dsh-jobs-local'
import { apply } from '../index.js'
import { install as installJobs } from '../src/host/jobs.js'
import { fakeContext } from './fake-ctx.js'

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 } },
  rooms: {},
  exchanges: [],
  questions: {},
}

// Mirrors `@deepseek-ai/dsh-jobs` & `@deepseek-ai/dsh-api-job-controller` exact wire contracts:
// JobView.output: { earliest, total, spillPaths? } with UTF-8 byte offsets (`total` is the
// offset the next chunk starts at). JobChunk: { at, text, channel?, gapBefore? } where `at`
// is the chunk's absolute UTF-8 byte offset. `readAt` returns whole chunks overlapping
// `[from, total)` (a chunk may start before `from`), `next` is the ring's current `total`,
// and `lossy` is true exactly when `from` fell below the oldest retained byte.
// JobEvent: { type: 'output', id, owner, total } | { type: 'status', job }
function makeFakeJobs() {
  const store = new Map([
    ['job-1', {
      id: 'job-1',
      owner: 'm1',
      kind: 'bash',
      label: 'npm run watch',
      status: 'running',
      startedAt: 1000,
      spillPaths: ['/tmp/job-1.log'],
      chunks: [
        { at: 0, text: 'line 1\n', channel: 'stdout' },
        { at: 7, text: 'warn 2\n', channel: 'stderr', gapBefore: true },
      ],
      kills: [],
      readCalls: 0,
      readAtCalls: [],
    }],
  ])
  const listeners = new Set()
  const byteEnd = job => job.chunks.reduce((end, c) => Math.max(end, c.at + Buffer.byteLength(c.text, 'utf8')), 0)
  const view = (job) => ({
    id: job.id,
    owner: job.owner,
    kind: job.kind,
    label: job.label,
    status: job.status,
    detail: job.detail,
    startedAt: job.startedAt,
    ...(job.finishedAt !== undefined ? { finishedAt: job.finishedAt } : {}),
    output: {
      earliest: job.earliest ?? 0,
      total: byteEnd(job),
      ...(job.spillPaths ? { spillPaths: job.spillPaths } : {}),
    },
  })
  return {
    store,
    emit(event) {
      for (const fn of listeners) fn(event)
    },
    service: {
      list: (owner) => [...store.values()].filter(j => j.owner === owner).map(view),
      get: (jobId, owner) => {
        const j = store.get(jobId)
        if (!j || j.owner !== owner) throw new Error('Job not found')
        return view(j)
      },
      // Destructive read (for model tool); host job-read must NEVER call this!
      read: (jobId, owner) => {
        const j = store.get(jobId)
        if (j && j.owner === owner) j.readCalls += 1
        return { chunks: [] }
      },
      // Non-consuming readAt (for UI inspection): whole chunks overlapping `[from, total)`.
      readAt: (jobId, cursor = 0, owner) => {
        const j = store.get(jobId)
        if (!j || j.owner !== owner) throw new Error('Job not found')
        j.readAtCalls.push(cursor)
        return {
          chunks: j.chunks.filter(c => c.at + Buffer.byteLength(c.text, 'utf8') > cursor),
          next: byteEnd(j),
          lossy: cursor < (j.earliest ?? 0),
        }
      },
      kill: (jobId, owner, reason) => {
        const j = store.get(jobId)
        if (!j || j.owner !== owner) throw new Error('Job not found')
        j.kills.push(reason)
        j.status = 'killed'
        j.detail = reason
        j.finishedAt = 2000
        for (const fn of listeners) fn({ type: 'status', job: view(j) })
        return 'stopping'
      },
      events: {
        subscribe: (_filter, fn) => {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
      },
    },
  }
}

function startHarness({ readOnly = false, group = false, jobsService } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-jobs-'))
  const team = group ? { ...TEAM, rooms: { room: { id: 'room', name: 'Ops', members: ['m1'], admin: 'm1', sessions: { m1: 'gm1' }, log: [] } } } : TEAM
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  if (readOnly) {
    // Hold state.lock under parent PID (a live external process) so this instance opens read-only.
    writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, at: Date.now() }))
  }
  const jobs = makeFakeJobs()
  const ctx = fakeContext({ services: { jobs: jobsService ?? jobs.service } })
  const routes = {}
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    routes[options.path] = options
    return register(options)
  }
  apply(ctx, { home })
  const call = async (endpoint, payload) => {
    const response = await routes['/api/bot'].fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return response.json()
  }
  return {
    ctx,
    jobs,
    call,
    stop: async () => {
      await ctx.dispose()
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    },
  }
}

test('group job output masks split vault matches and does not expose raw spill paths', async () => {
  const env = startHarness({ group: true })
  try {
    assert.equal((await env.call('secret-set', { name: 'JOB_KEY', purpose: 'private job purpose', value: 'synthetic job value' })).ok, true)
    const job = env.jobs.store.get('job-1')
    job.owner = 'gm1'
    job.label = 'JOB_KEY'
    job.chunks = [{ at: 0, text: 'synthetic job ', channel: 'stdout' }, { at: 14, text: 'value\n', channel: 'stdout' }]
    const listed = await env.call('job-list', { sessionId: 'gm1' })
    assert.equal(listed.value.jobs[0].label, '[secret]')
    assert.equal(listed.value.jobs[0].output.spillPaths, undefined)
    const read = await env.call('job-read', { sessionId: 'gm1', jobId: 'job-1' })
    assert.equal(read.value.text, '[secret]\n')
    assert.equal(read.value.job.output.spillPaths, undefined)
    const resumed = await env.call('job-read', { sessionId: 'gm1', jobId: 'job-1', from: 14 })
    assert.equal(resumed.value.text, '[secret]\n')
    job.chunks[1].gapBefore = true
    const lossy = await env.call('job-read', { sessionId: 'gm1', jobId: 'job-1', from: 14 })
    assert.equal(lossy.value.text, '[output withheld: earlier text unavailable]')
    assert.equal((await env.call('job-read', { sessionId: 'gm1', jobId: 'missing' })).ok, false)
  } finally {
    await env.stop()
  }
})

test('job-list, non-consuming job-read (preserving channel, gapBefore, spillPaths), and job-kill work through api/bot', async () => {
  const env = startHarness()
  try {
    const listed = await env.call('job-list', { sessionId: 'm1' })
    assert.equal(listed.ok, true)
    assert.equal(listed.value.jobs.length, 1)
    assert.equal(listed.value.jobs[0].id, 'job-1')
    assert.equal(listed.value.jobs[0].status, 'running')
    assert.deepEqual(listed.value.jobs[0].output, { earliest: 0, total: 14, spillPaths: ['/tmp/job-1.log'] })

    const read1 = await env.call('job-read', { sessionId: 'm1', jobId: 'job-1', from: 0 })
    assert.equal(read1.ok, true)
    assert.equal(read1.value.text, 'line 1\nwarn 2\n')
    assert.equal(read1.value.next, 14)
    // read.lossy only reports eviction loss (from < earliest); producer gaps keep their chunk marker.
    assert.equal(read1.value.lossy, false)
    assert.deepEqual(read1.value.chunks, [
      { at: 0, text: 'line 1\n', channel: 'stdout' },
      { at: 7, text: 'warn 2\n', channel: 'stderr', gapBefore: true },
    ])
    const rawJob = env.jobs.store.get('job-1')
    assert.equal(rawJob.readCalls, 0, 'job-read must NEVER consume the model read cursor')
    assert.deepEqual(rawJob.readAtCalls, [0])

    // Incremental append reads only the newly added chunk.
    rawJob.chunks.push({ at: 14, text: 'line 3\n', channel: 'log' })
    const read2 = await env.call('job-read', { sessionId: 'm1', jobId: 'job-1', from: read1.value.next })
    assert.equal(read2.ok, true)
    assert.equal(read2.value.text, 'line 3\n')
    assert.deepEqual(read2.value.chunks, [{ at: 14, text: 'line 3\n', channel: 'log' }])
    assert.equal(read2.value.next, 21)

    const killed = await env.call('job-kill', { sessionId: 'm1', jobId: 'job-1' })
    assert.equal(killed.ok, true)
    assert.equal(killed.value.job.status, 'killed')
    assert.deepEqual(rawJob.kills, ['cancelled by the user'])
  } finally {
    await env.stop()
  }
})

test('jobs.events output notices forward event.owner and event.id into local SSE feed', async () => {
  const jobs = makeFakeJobs()
  const localEvents = []
  const disposers = []
  const ctx = {
    get: name => (name === 'jobs' ? jobs.service : undefined),
    effect: fn => { disposers.push(fn()) },
  }
  const rt = {
    ctx,
    readOnly: () => undefined,
    publishLocalFeed: (event, data) => { localEvents.push({ event, data }) },
  }
  installJobs(rt)
  try {
    // Single-job DSH output event carries owner & id at top level (not under event.job).
    jobs.emit({ type: 'output', id: 'job-1', owner: 'm1', total: 3 })
    await new Promise(resolve => setTimeout(resolve, 250))
    assert.deepEqual(localEvents, [{ event: 'jobs', data: { sessionId: 'm1', jobId: 'job-1' } }])

    // Multiple jobs changing for the same session within the coalesce window emit session-level notice.
    localEvents.length = 0
    jobs.emit({ type: 'output', id: 'job-1', owner: 'm1', total: 4 })
    jobs.emit({ type: 'output', id: 'job-2', owner: 'm1', total: 1 })
    await new Promise(resolve => setTimeout(resolve, 250))
    assert.deepEqual(localEvents, [{ event: 'jobs', data: { sessionId: 'm1' } }])
  } finally {
    for (const d of disposers) d?.()
  }
})

test('job-kill is refused in read-only windows and unknown jobs return bot/not-found', async () => {
  const env = startHarness({ readOnly: true })
  try {
    // Reads stay allowed in read-only windows.
    const listed = await env.call('job-list', { sessionId: 'm1' })
    assert.equal(listed.ok, true)

    // Kill is refused in read-only windows.
    const killed = await env.call('job-kill', { sessionId: 'm1', jobId: 'job-1' })
    assert.equal(killed.ok, false)
    assert.equal(killed.error.code, 'bot/read-only')
    assert.equal(env.jobs.store.get('job-1').kills.length, 0)

    const missing = await env.call('job-read', { sessionId: 'm1', jobId: 'nope' })
    assert.equal(missing.ok, false)
    assert.equal(missing.error.code, 'bot/not-found')
  } finally {
    await env.stop()
  }
})

// A byte-contiguous job record for the fake registry: offsets must be absolute UTF-8
// byte positions exactly as `dsh-jobs-local`'s OutputRing assigns them.
function seedJob(env, { id = 'job-x', owner = 'gm1', status = 'running', chunks = [], ...rest } = {}) {
  env.jobs.store.set(id, {
    id,
    owner,
    kind: 'bash',
    label: 'test job',
    status,
    startedAt: 1000,
    chunks,
    kills: [],
    readCalls: 0,
    readAtCalls: [],
    ...rest,
  })
  return env.jobs.store.get(id)
}

async function groupHarnessWithSecret(t) {
  const env = startHarness({ group: true })
  t.after(() => env.stop())
  assert.equal((await env.call('secret-set', { name: 'JOB_KEY', purpose: 'private job purpose', value: 'synthetic job value' })).ok, true)
  return env
}

const bytes = text => Buffer.byteLength(text, 'utf8')

test('group job-read on a terminal job flushes a trailing exact secret as [secret] with next at the byte total', async (t) => {
  const env = await groupHarnessWithSecret(t)
  for (const status of ['completed', 'killed', 'failed']) {
    const text = `log line\nsynthetic job value`
    seedJob(env, { id: `job-${status}`, status, chunks: [{ at: 0, text, channel: 'stdout' }] })
    const read = await env.call('job-read', { sessionId: 'gm1', jobId: `job-${status}` })
    assert.equal(read.ok, true)
    assert.equal(read.value.text, 'log line\n[secret]', `${status} terminal flush must complete the secret`)
    assert.equal(read.value.next, bytes(text), 'terminal next is the exact UTF-8 byte total')
    assert.equal(read.value.chunks.at(-1).text, '[secret]')
    assert.equal(read.value.chunks.at(-1).channel, 'stdout')
    // A re-poll at the returned cursor returns nothing at all.
    const again = await env.call('job-read', { sessionId: 'gm1', jobId: `job-${status}`, from: read.value.next })
    assert.equal(again.value.text, '')
    assert.deepEqual(again.value.chunks, [])
    assert.equal(again.value.next, bytes(text))
  }
})

test('group job-read on a terminal job preserves a trailing benign secret prefix byte-for-byte', async (t) => {
  const env = await groupHarnessWithSecret(t)
  const text = 'synthetic job val'
  seedJob(env, { status: 'completed', chunks: [{ at: 0, text, channel: 'stderr' }] })
  const read = await env.call('job-read', { sessionId: 'gm1', jobId: 'job-x' })
  assert.equal(read.ok, true)
  assert.equal(read.value.text, 'synthetic job val', 'benign prefix is never truncated once the job settles')
  assert.equal(read.value.next, bytes(text))
  assert.equal(read.value.chunks.at(-1).at, 0)
  assert.equal(read.value.chunks.at(-1).channel, 'stderr')
})

test('group job-read never flushes held-back bytes while the job is only stopping', async (t) => {
  const env = await groupHarnessWithSecret(t)
  seedJob(env, { status: 'stopping', chunks: [{ at: 0, text: 'synthetic job value', channel: 'stdout' }] })
  const read = await env.call('job-read', { sessionId: 'gm1', jobId: 'job-x' })
  assert.equal(read.ok, true)
  assert.equal(read.value.text, '', 'stopping is live: the suffix is still eligible for more bytes')
  assert.equal(read.value.next, 0)
  // Once the job settles with no further output, the same cursor flushes the tail.
  env.jobs.store.get('job-x').status = 'completed'
  const flushed = await env.call('job-read', { sessionId: 'gm1', jobId: 'job-x', from: read.value.next })
  assert.equal(flushed.value.text, '[secret]')
  assert.equal(flushed.value.next, bytes('synthetic job value'))
})

test('group job-read incremental polls hold a split secret, release it once, and never duplicate or lose bytes', async (t) => {
  const env = await groupHarnessWithSecret(t)
  const job = seedJob(env, { chunks: [{ at: 0, text: 'out: synthetic job val', channel: 'stdout' }] })

  const read1 = await env.call('job-read', { sessionId: 'gm1', jobId: 'job-x' })
  assert.equal(read1.ok, true)
  assert.equal(read1.value.text, 'out: ')
  assert.equal(read1.value.next, 5, 'next stops before the 17 held-back bytes (22 - 17 = 5)')

  job.chunks.push({ at: 22, text: 'ue rest\n', channel: 'stdout' })
  const read2 = await env.call('job-read', { sessionId: 'gm1', jobId: 'job-x', from: read1.value.next })
  assert.equal(read2.value.text, '[secret] rest\n', 'held bytes resolve exactly once, as the masked secret')
  assert.equal(read2.value.next, bytes('out: synthetic job value rest\n'))
  assert.ok(!read2.value.text.includes('out: '), 'no duplication of already-emitted bytes')

  const read3 = await env.call('job-read', { sessionId: 'gm1', jobId: 'job-x', from: read2.value.next })
  assert.equal(read3.value.text, '', 'live re-poll with no new bytes emits nothing')
  assert.equal(read3.value.next, read2.value.next)

  job.status = 'completed'
  const read4 = await env.call('job-read', { sessionId: 'gm1', jobId: 'job-x', from: read3.value.next })
  assert.equal(read4.value.text, '', 'terminal poll with no new bytes returns empty')
  assert.deepEqual(read4.value.chunks, [])
  assert.equal(read4.value.next, read2.value.next)
})

test('group job-read flushes a benign tail on completion with no new chunks, then stays empty at the cursor', async (t) => {
  const env = await groupHarnessWithSecret(t)
  const job = seedJob(env, { chunks: [
    { at: 0, text: 'prefix ', channel: 'stdout' },
    { at: 7, text: 'synthetic job val', channel: 'stdout' },
  ] })

  const read1 = await env.call('job-read', { sessionId: 'gm1', jobId: 'job-x' })
  assert.equal(read1.value.text, 'prefix ')
  assert.equal(read1.value.next, 7)

  job.status = 'completed'
  const read2 = await env.call('job-read', { sessionId: 'gm1', jobId: 'job-x', from: read1.value.next })
  assert.equal(read2.value.text, 'synthetic job val', 'the benign tail flushes with zero duplication')
  assert.equal(read2.value.next, 24)

  const read3 = await env.call('job-read', { sessionId: 'gm1', jobId: 'job-x', from: read2.value.next })
  assert.equal(read3.value.text, '')
  assert.deepEqual(read3.value.chunks, [])
  assert.equal(read3.value.next, 24)
})

test('group job-read tracks exact UTF-8 byte offsets across CJK and 4-byte emoji around a split secret', async (t) => {
  const env = await groupHarnessWithSecret(t)
  const head = 'caf\u00e9 \u4f60\u597d'
  const tail = '\u4e16\u754c\ud83d\ude42\n'
  const job = seedJob(env, { chunks: [
    { at: 0, text: head, channel: 'stdout' },
    { at: bytes(head), text: 'synthetic job val', channel: 'stdout' },
  ] })

  const read1 = await env.call('job-read', { sessionId: 'gm1', jobId: 'job-x' })
  assert.equal(read1.value.text, head)
  assert.equal(read1.value.next, bytes(head), 'next is a UTF-8 byte offset, not a code-unit index')

  job.chunks.push({ at: bytes(head) + bytes('synthetic job val'), text: 'ue' + tail, channel: 'stdout' })
  const read2 = await env.call('job-read', { sessionId: 'gm1', jobId: 'job-x', from: read1.value.next })
  // 'ue' completes the secret exactly, so it is consumed into '[secret]'; only the tail follows.
  assert.equal(read2.value.text, '[secret]' + tail)
  assert.equal(read2.value.next, bytes(head) + bytes('synthetic job value') + bytes(tail))
  assert.ok(head + read2.value.text === head + '[secret]' + tail, 'concatenated text matches exactly')

  // A poll at the final cursor returns empty, byte-exactly at the multibyte stream end.
  const read3 = await env.call('job-read', { sessionId: 'gm1', jobId: 'job-x', from: read2.value.next })
  assert.equal(read3.value.text, '')
  assert.equal(read3.value.next, read2.value.next)
})

test('group job-read re-reads once when a live job settles between get and readAt, never leaking a half secret', async (t) => {
  const env = await groupHarnessWithSecret(t)
  const job = seedJob(env, { chunks: [{ at: 0, text: 'synthetic job val', channel: 'stdout' }] })
  const service = env.jobs.service
  const originalReadAt = service.readAt
  let armed = true
  service.readAt = (jobId, cursor, owner) => {
    const snapshot = originalReadAt(jobId, cursor, owner)
    if (armed) {
      armed = false
      // The job settles with its final bytes after the snapshot but before the
      // post-read projection: the observed ring predates settlement.
      job.chunks.push({ at: 17, text: 'ue', channel: 'stdout' })
      job.status = 'completed'
      job.finishedAt = 2000
    }
    return snapshot
  }
  try {
    const read = await env.call('job-read', { sessionId: 'gm1', jobId: 'job-x' })
    assert.equal(read.ok, true)
    assert.equal(read.value.text, '[secret]', 'the re-read sees the settled ring and masks the whole secret')
    assert.equal(read.value.next, bytes('synthetic job value'))
    assert.ok(!read.value.text.includes('synthetic'), 'no unmasked half secret ever leaks')
    assert.equal(job.readAtCalls.length, 2, 'exactly one extra readAt against the post-settlement ring')
  } finally {
    service.readAt = originalReadAt
  }
})

test('group job-read suppresses the terminal flush when the settlement re-read is unavailable', async (t) => {
  const env = await groupHarnessWithSecret(t)
  const job = seedJob(env, { chunks: [{ at: 0, text: 'synthetic job val', channel: 'stdout' }] })
  const service = env.jobs.service
  const originalReadAt = service.readAt
  let calls = 0
  service.readAt = (jobId, cursor, owner) => {
    calls += 1
    const snapshot = originalReadAt(jobId, cursor, owner)
    if (calls === 1) {
      job.chunks.push({ at: 17, text: 'ue', channel: 'stdout' })
      job.status = 'completed'
    }
    if (calls === 2) throw new Error('transient read failure')
    return snapshot
  }
  try {
    const read = await env.call('job-read', { sessionId: 'gm1', jobId: 'job-x' })
    assert.equal(read.ok, true)
    assert.equal(read.value.text, '', 'flush withheld: flushing the stale snapshot would leak half the secret')
    assert.ok(!read.value.text.includes('synthetic'))
    // The next poll re-reads successfully and completes the secret exactly once.
    const retry = await env.call('job-read', { sessionId: 'gm1', jobId: 'job-x', from: read.value.next })
    assert.equal(retry.value.text, '[secret]')
    assert.equal(retry.value.next, bytes('synthetic job value'))
  } finally {
    service.readAt = originalReadAt
  }
})

test('group job-read withholds everything when retention evicted the head (earliest > 0)', async (t) => {
  const env = await groupHarnessWithSecret(t)
  const text = 'synthetic job value'
  seedJob(env, { earliest: 50, status: 'completed', chunks: [{ at: 50, text, channel: 'stdout' }] })
  const read = await env.call('job-read', { sessionId: 'gm1', jobId: 'job-x' })
  assert.equal(read.ok, true)
  assert.equal(read.value.text, '[output withheld: earlier text unavailable]')
  assert.ok(!read.value.text.includes('[secret]'), 'withheld output is never flushed across an eviction gap')
  assert.equal(read.value.next, 50 + bytes(text), 'next still advances so clients make progress')
  assert.equal(read.value.lossy, false)
})

test('group job-read drops buffered pending bytes at a producer gap instead of leaking them later', async (t) => {
  const env = await groupHarnessWithSecret(t)
  seedJob(env, { status: 'completed', chunks: [
    { at: 0, text: 'synthetic job val', channel: 'stdout' },
    { at: 17, text: 'ue tail', channel: 'stdout', gapBefore: true },
  ] })
  const read = await env.call('job-read', { sessionId: 'gm1', jobId: 'job-x' })
  assert.equal(read.ok, true)
  assert.equal(read.value.text, '[output withheld: earlier text unavailable]')
  assert.ok(!read.value.text.includes('synthetic'), 'buffered pre-gap bytes never leak past the gap')
  assert.ok(!read.value.text.includes('[secret]'), 'no flush past a gap')
  assert.equal(read.value.next, bytes('synthetic job value tail'))
})

test('group job-read against the real LocalJobRegistry reproduces byte-exact hold-back and terminal flush', async (t) => {
  const jobsCtx = new Context()
  t.after(() => jobsCtx.fiber.dispose())
  await jobsCtx.plugin(LocalJobRegistry)
  jobsCtx.jobs.attachController('jobs.test')
  const env = startHarness({ group: true, jobsService: jobsCtx.jobs })
  t.after(() => env.stop())
  assert.equal((await env.call('secret-set', { name: 'JOB_KEY', purpose: 'private job purpose', value: 'synthetic job value' })).ok, true)

  const done = Promise.withResolvers()
  let handle
  const jobId = jobsCtx.jobs.start({
    kind: 'bash',
    label: 'vault job',
    run: (h) => {
      handle = h
      return { done: done.promise, cancel: () => done.resolve({ status: 'killed' }) }
    },
  })
  handle.append('synthetic job val')

  const read1 = await env.call('job-read', { sessionId: 'gm1', jobId })
  assert.equal(read1.ok, true)
  assert.equal(read1.value.text, '')
  assert.equal(read1.value.next, 0, 'the whole benign prefix stays held back byte-exactly')

  handle.append('ue')
  const read2 = await env.call('job-read', { sessionId: 'gm1', jobId: jobId, from: read1.value.next })
  assert.equal(read2.value.text, '', 'a complete secret at end of stream stays held back while live')
  assert.equal(read2.value.next, 0)

  done.resolve({ status: 'completed' })
  const deadlineAt = Date.now() + 5000
  while (jobsCtx.jobs.get(jobId).status !== 'completed') {
    assert.ok(Date.now() < deadlineAt, 'job settles')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  const read3 = await env.call('job-read', { sessionId: 'gm1', jobId, from: read2.value.next })
  assert.equal(read3.value.text, '[secret]')
  assert.equal(read3.value.next, bytes('synthetic job value'))
  assert.equal(read3.value.job.output.total, bytes('synthetic job value'))
})

test('interleaved stderr never splits a stdout vault secret, mislabels channels, or duplicates bytes', async (t) => {
  const env = startHarness({ group: true })
  t.after(() => env.stop())
  assert.equal((await env.call('secret-set', { name: 'JOB_KEY', purpose: 'private job purpose', value: 'synthetic job value' })).ok, true)
  const job = env.jobs.store.get('job-1')
  job.owner = 'gm1'
  job.status = 'running'
  job.chunks = [
    { at: 0, text: 'hi ', channel: 'stdout' },
    { at: 3, text: 'synthetic job val', channel: 'stdout' },
    { at: 20, text: 'E', channel: 'stderr' },
  ]
  const live1 = await env.call('job-read', { sessionId: 'gm1', jobId: 'job-1' })
  assert.equal(live1.ok, true)
  assert.deepEqual(live1.value.chunks, [{ at: 0, text: 'hi ', channel: 'stdout' }])
  assert.equal(live1.value.next, 3, 'stderr after held stdout stays behind holdCursor so single-cursor polling never duplicates it')

  job.chunks.push({ at: 21, text: 'ue\n', channel: 'stdout' })
  const live2 = await env.call('job-read', { sessionId: 'gm1', jobId: 'job-1', from: live1.value.next })
  assert.deepEqual(live2.value.chunks, [
    { at: 3, text: '[secret]\n', channel: 'stdout' },
    { at: 20, text: 'E', channel: 'stderr' },
  ])
  assert.equal(live2.value.next, 24)
  assert.ok(!live2.value.text.includes('synthetic'))
  assert.ok(!live2.value.text.includes('ue'))

  // Single-shot read reproduces the exact same channel isolation and accurate `at` offsets.
  const full = await env.call('job-read', { sessionId: 'gm1', jobId: 'job-1', from: 0 })
  assert.deepEqual(full.value.chunks, [
    { at: 0, text: 'hi ', channel: 'stdout' },
    { at: 3, text: '[secret]\n', channel: 'stdout' },
    { at: 20, text: 'E', channel: 'stderr' },
  ])
  assert.equal(full.value.next, 24)

  // Terminal poll after catch-up emits nothing.
  job.status = 'completed'
  const done = await env.call('job-read', { sessionId: 'gm1', jobId: 'job-1', from: live2.value.next })
  assert.deepEqual(done.value.chunks, [])
  assert.equal(done.value.next, 24)
})

test('partial pending release across interleaved stderr keeps exact segment offsets', async (t) => {
  const env = startHarness({ group: true })
  t.after(() => env.stop())
  assert.equal((await env.call('secret-set', { name: 'PARTIAL_KEY_1', purpose: 'segment test', value: 'abcy' })).ok, true)
  assert.equal((await env.call('secret-set', { name: 'PARTIAL_KEY_2', purpose: 'segment test', value: 'bcde' })).ok, true)
  const job = env.jobs.store.get('job-1')
  job.owner = 'gm1'
  job.status = 'running'
  job.chunks = [
    { at: 0, text: 'xxabc', channel: 'stdout' },
    { at: 5, text: 'E', channel: 'stderr' },
    { at: 6, text: 'd', channel: 'stdout' },
  ]
  const p1 = await env.call('job-read', { sessionId: 'gm1', jobId: 'job-1', from: 0 })
  assert.deepEqual(p1.value.chunks, [
    { at: 0, text: 'xx', channel: 'stdout' },
    { at: 2, text: 'a', channel: 'stdout' },
  ])
  assert.equal(p1.value.next, 3, 'pending `bcd` starts at offset 3 before stderr E, not 7 - 3 = 4')

  job.chunks.push({ at: 7, text: 'e', channel: 'stdout' })
  job.status = 'completed'
  const p2 = await env.call('job-read', { sessionId: 'gm1', jobId: 'job-1', from: p1.value.next })
  assert.deepEqual(p2.value.chunks, [
    { at: 3, text: '[secret]', channel: 'stdout' },
    { at: 5, text: 'E', channel: 'stderr' },
  ])
  assert.equal(p2.value.next, 8)
})

test('terminal flush releases pending stdout and held stderr without new stdout chunks', async (t) => {
  const env = startHarness({ group: true })
  t.after(() => env.stop())
  assert.equal((await env.call('secret-set', { name: 'JOB_KEY', purpose: 'p', value: 'synthetic job value' })).ok, true)
  const job = env.jobs.store.get('job-1')
  job.owner = 'gm1'
  job.status = 'running'
  job.chunks = [
    { at: 0, text: 'synthetic', channel: 'stdout' },
    { at: 9, text: 'warn\n', channel: 'stderr' },
  ]
  const live = await env.call('job-read', { sessionId: 'gm1', jobId: 'job-1' })
  assert.deepEqual(live.value.chunks, [])
  assert.equal(live.value.next, 0)

  job.status = 'completed'
  const fin = await env.call('job-read', { sessionId: 'gm1', jobId: 'job-1', from: live.value.next })
  assert.deepEqual(fin.value.chunks, [
    { at: 0, text: 'synthetic', channel: 'stdout' },
    { at: 9, text: 'warn\n', channel: 'stderr' },
  ])
  assert.equal(fin.value.next, 14)

  const empty = await env.call('job-read', { sessionId: 'gm1', jobId: 'job-1', from: fin.value.next })
  assert.deepEqual(empty.value.chunks, [])
  assert.equal(empty.value.next, 14)
})

test('unknown or missing job status fails closed and suppresses terminal flush, and fully-held chunks emit no empty entries', async (t) => {
  const env = startHarness({ group: true })
  t.after(() => env.stop())
  assert.equal((await env.call('secret-set', { name: 'JOB_KEY', purpose: 'p', value: 'synthetic job value' })).ok, true)
  const job = env.jobs.store.get('job-1')
  job.owner = 'gm1'
  job.chunks = [
    { at: 0, text: 'ok ', channel: 'stdout' },
    { at: 3, text: 'synth', channel: 'stdout' },
  ]
  for (const status of [undefined, 'paused', 'queued']) {
    job.status = status
    const res = await env.call('job-read', { sessionId: 'gm1', jobId: 'job-1', from: 0 })
    assert.deepEqual(res.value.chunks, [{ at: 0, text: 'ok ', channel: 'stdout' }], `status=${String(status)} must not flush or push empty chunk`)
    assert.equal(res.value.next, 3)
  }
})

test('real LocalJobRegistry masks stdout secret interleaved with stderr chunks', async (t) => {
  const jobsCtx = new Context()
  t.after(() => jobsCtx.fiber.dispose())
  await jobsCtx.plugin(LocalJobRegistry)
  jobsCtx.jobs.attachController('jobs.test')
  const env = startHarness({ group: true, jobsService: jobsCtx.jobs })
  t.after(() => env.stop())
  assert.equal((await env.call('secret-set', { name: 'JOB_KEY', purpose: 'p', value: 'synthetic job value' })).ok, true)

  const done = Promise.withResolvers()
  let handle
  const jobId = jobsCtx.jobs.start({
    kind: 'bash',
    label: 'interleaved bash',
    run: (h) => {
      handle = h
      return { done: done.promise, cancel: () => done.resolve({ status: 'killed' }) }
    },
  })
  handle.append('synthetic job val', { channel: 'stdout' })
  handle.append('E', { channel: 'stderr' })
  const r1 = await env.call('job-read', { sessionId: 'gm1', jobId })
  assert.deepEqual(r1.value.chunks, [])
  assert.equal(r1.value.next, 0)

  handle.append('ue\n', { channel: 'stdout' })
  const r2 = await env.call('job-read', { sessionId: 'gm1', jobId, from: r1.value.next })
  assert.deepEqual(r2.value.chunks, [
    { at: 0, text: '[secret]\n', channel: 'stdout' },
    { at: 17, text: 'E', channel: 'stderr' },
  ])
  assert.equal(r2.value.next, bytes('synthetic job val') + bytes('E') + bytes('ue\n'))
  done.resolve({ status: 'completed' })
})
