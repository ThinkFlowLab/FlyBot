// Crash durability of the core host state files (Sprint #12, track S12-2):
// store.js state.json, phone.js phone.json, cloud-auth.js cloud-auth.json and
// handoffs.js handoff-results files must publish atomically, flush file bytes
// before the rename, and fsync the containing directory after it.
//
// The invariants pinned here:
//   1. `seen` in store.js stamps the identity of the file the save itself
//      published, captured before the rename and discriminated by dev:ino —
//      an outside overwrite of state.json, even a same-length replacement with
//      the original mtime restored through utimes, is always detected as an
//      external change, never adopted as this host's own write.
//   2. A directory-fsync failure AFTER the atomic rename can never un-publish
//      the write, so the save still resolves committed and transactional
//      callers (the im account swap) never half-rollback credentials for a
//      change that is already the truth on disk. A save that explicitly asks
//      for the durability barrier (`requireDurable`) instead rejects with
//      `published: true` — committed everywhere, durability unproven, and the
//      caller aborts its NEXT step without ever rolling back the write.
//   3. Revoking a paired phone drops its live tunnel even when the disk flush
//      fails — revocation is a security operation, never hostage to fsync —
//      and the owed persistence can be retried instead of leaving the
//      pre-failure phone.json to re-pair the device on the next start. The
//      revocation write is a strict durability barrier: a rename whose
//      directory flush cannot be proven never reports success and never
//      clears the retry state, because a power loss inside that window
//      resurrects the pre-revocation phone.json and re-grants the device.
//      Ordinary (non-revocation) writes stay lenient — published is truth —
//      but they only settle owed revocations behind the same proven flush.
//   4. Synchronous small-file writers (phone.json, cloud-auth.json,
//      handoff-results) flush bytes and fsync the directory through the same
//      files.js primitives, preserving private file permissions, and the first
//      creation of handoff-results/ also flushes its parent directory.
//
// Platform note: directory fsync is a documented no-op on Windows (see
// files.js), so every assertion and injection that needs a directory fsync is
// gated behind process.platform !== 'win32'; the cross-platform legs —
// flushed file bytes, atomic renames, revocations, cleanup — are asserted
// unconditionally.
import assert from 'node:assert/strict'
import fs, { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { after, test } from 'node:test'
import { apply } from '../index.js'
import { RelayTransport, RpcClient, SecureTransport, deviceIdFor, generateKeyPair, parsePairingUri, randomToken } from '../link.js'
import { startRelayServer } from '../../link/server/server.ts'
import { install as installCloudAuth } from '../src/host/cloud-auth.js'
import { install as installHandoffs } from '../src/host/handoffs.js'
import { install as installStore } from '../src/host/store.js'
import { TEXT_KEPT } from '../src/host/constants.js'
import { fakeContext } from './fake-ctx.js'
import { EIO, assertPublishOrder, createCleanup, settle, skipOnWindows, spyFs } from './fs-durability-spy.js'

const relay = await startRelayServer()
after(() => relay.close())

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  whaleStored: true,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', capabilities: [], createdAt: 1 },
  },
  rooms: {},
  capabilities: { items: {} },
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

// --- store.js harness (the minimal runtime shape of store.test.js) ------------
function storeRuntime(t, cleanup, saved) {
  const home = cleanup.dir('ds-bot-csd-store-')
  const statePath = join(home, 'state.json')
  if (saved !== undefined) writeFileSync(statePath, typeof saved === 'string' ? saved : JSON.stringify(saved))
  const warnings = []
  const disposers = []
  const services = new Map()
  const ctx = {
    logger: { warn: (...args) => warnings.push(args) },
    provide: (name, value) => services.set(name, value),
    effect(execute) {
      const dispose = execute()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
  }
  const rt = {
    ctx,
    home,
    statePath,
    autoRoomName: () => 'Room',
    retitleRoom: async () => {},
    warn: (...args) => warnings.push(args),
  }
  installStore(rt)
  let disposed
  const dispose = () => {
    disposed ??= Promise.all(disposers.splice(0).map(cleanupFn => cleanupFn()))
    return disposed
  }
  cleanup.dispose(dispose)
  return { rt, home, statePath, warnings, dispose }
}

// --- store.js: state.json -----------------------------------------------------

test('store.js save() flushes state.json bytes, renames atomically, and fsyncs the directory after the rename', async (t) => {
  const cleanup = createCleanup(t)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const { rt, statePath } = storeRuntime(t, cleanup, TEAM)
  await rt.load()
  spy.clear()

  rt.state.bots.m1.role = 'Updated'
  const result = await rt.save()

  const target = statePath
  const writeIdx = spy.events.findIndex(e => e.op === 'writeFile' && e.path.endsWith('.tmp'))
  assert.ok(writeIdx !== -1, 'the state snapshot must be written to a temp file first')
  assert.equal(spy.events[writeIdx].flush, true, 'the temp write flushes its bytes before the rename publishes them (#2238)')
  const renameIdx = spy.events.findIndex(e => (e.op === 'rename' || e.op === 'renameSync') && e.dst === target)
  assert.ok(renameIdx !== -1, 'the state snapshot must publish through an atomic rename')
  assert.ok(renameIdx > writeIdx, 'the rename publishes only after the flushed temp write completed')
  if (process.platform !== 'win32') {
    const dirSyncIdx = spy.events.findIndex((e, i) => i > renameIdx && e.op === 'fsync' && e.path === rt.home)
    assert.ok(dirSyncIdx !== -1, 'the home directory must be fsynced AFTER the atomic rename publishes state.json')
    assert.equal(result?.durable, true, 'the save reports its directory flush as proven durable')
  }
})

test('store.js: a directory-fsync failure after the rename does not reject or roll back the published save', { skip: skipOnWindows }, async (t) => {
  const cleanup = createCleanup(t)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const { rt, statePath, warnings } = storeRuntime(t, cleanup, TEAM)
  await rt.load()

  // Inject exactly one EIO into the async directory fsync, armed only for the
  // next save's post-rename flush of the home directory.
  let injected = false
  spy.setOnDirSync(async (path) => {
    if (!injected && path === rt.home) {
      injected = true
      throw EIO()
    }
  })

  // Invariant #2: post-publish directory fsync failure resolves committed.
  // A transactional save in the exact shape im/index.js uses for the account
  // swap — stage applies the mutation and returns its revert, commit re-applies
  // it through the same path — must run its commit, never half-rollback for a
  // write already published on disk.
  let committed = false
  let staged = false
  const applySwap = () => { rt.state.bots.m1.instructions = 'swapped-instructions' }
  rt.state.bots.m1.role = 'Swapped'
  const savePromise = rt.save({
    required: true,
    stage: () => {
      staged = true
      const prev = rt.state.bots.m1.instructions
      applySwap()
      return () => { rt.state.bots.m1.instructions = prev }
    },
    commit: () => {
      committed = true
      applySwap()
    },
    syncRename: true,
  })
  await assert.doesNotReject(savePromise, 'a post-publish directory fsync failure must never reject the save')
  assert.equal(injected, true, 'the injected directory fsync failure must actually have fired')
  assert.equal(staged, true)
  assert.equal(committed, true, 'the transaction commit must land: the write is already published atomically')
  assert.equal(rt.state.bots.m1.instructions, 'swapped-instructions', 'in-memory commit must not be rolled back')
  const onDisk = JSON.parse(readFileSync(statePath, 'utf8'))
  assert.equal(onDisk.bots.m1.instructions, 'swapped-instructions', 'disk and memory agree: the committed state is the truth on disk')
  assert.equal(onDisk.bots.m1.role, 'Swapped')
  assert.ok(
    warnings.some(args => args.map(String).join(' ').includes('directory could not be flushed')),
    'a durability warning must surface instead of a silent swallow',
  )
  spy.setOnDirSync(null)

  // After the degraded save the host still owns the lock and `seen` matches its
  // own write: the very next save must not mistake the published file for an
  // external change.
  rt.state.bots.m1.role = 'After'
  await rt.save({ required: true })
  assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).bots.m1.role, 'After')
})

test('store.js: a requireDurable save whose directory flush fails rejects with published:true and never rolls back', { skip: skipOnWindows }, async (t) => {
  const cleanup = createCleanup(t)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const { rt, statePath } = storeRuntime(t, cleanup, TEAM)
  await rt.load()

  let injected = false
  spy.setOnDirSync(async (path) => {
    if (!injected && path === rt.home) {
      injected = true
      throw EIO()
    }
  })

  // The barrier contract: `requireDurable` turns the post-publish flush into a
  // hard gate. The rejection MUST carry published:true — the commit stands in
  // memory and atomically on disk — so a transactional caller aborts whatever
  // step the barrier guarded without ever rolling the write back.
  let committed = false
  rt.state.bots.m1.role = 'Barrier'
  await assert.rejects(
    rt.save({
      required: true,
      stage: () => {
        rt.state.bots.m1.instructions = 'barrier-instructions'
        return () => { rt.state.bots.m1.instructions = '' }
      },
      commit: () => {
        committed = true
        rt.state.bots.m1.instructions = 'barrier-instructions'
      },
      syncRename: true,
      requireDurable: true,
    }),
    (error) => {
      assert.equal(error.code, 'EDURABILITY', 'the durability barrier failure is distinctly coded')
      assert.equal(error.published, true, 'the rejection must admit the write is published: rolling back is forbidden')
      assert.equal(error.durable, false)
      return true
    },
  )
  assert.equal(injected, true, 'the injected directory fsync failure must actually have fired')
  assert.equal(committed, true, 'the transaction commit landed: the write is published atomically')
  assert.equal(rt.state.bots.m1.instructions, 'barrier-instructions', 'the in-memory commit is never reverted')
  assert.equal(
    JSON.parse(readFileSync(statePath, 'utf8')).bots.m1.instructions,
    'barrier-instructions',
    'the disk carries the committed state — a rollback would diverge memory from disk',
  )
  spy.setOnDirSync(null)

  // Once the flush can land again the same barrier resolves, reporting durable.
  rt.state.bots.m1.role = 'Recovered'
  const result = await rt.save({ required: true, requireDurable: true })
  assert.equal(result?.durable, true)
})

test('store.js: an external overwrite of state.json inside the post-rename flush window is never stamped as our own write', { skip: skipOnWindows }, async (t) => {
  const cleanup = createCleanup(t)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const { rt, statePath } = storeRuntime(t, cleanup, TEAM)
  await rt.load()

  // Arm: the next directory fsync over the home directory (the post-rename
  // flush of the targeted save) synchronously overwrites state.json with an
  // external team's bytes — different size, so no stamp collision is possible —
  // before the fsync completes. This is exactly the race window invariant #1
  // closes: `seen` must name the identity of the file THIS save published
  // (captured from the temp file before the rename), not whatever file a later
  // re-stat of state.json happens to find.
  let overwritten = false
  spy.setOnDirSync(async (path) => {
    if (!overwritten && path === rt.home) {
      overwritten = true
      const external = {
        ...TEAM,
        revision: 99,
        bots: {
          m1: { id: 'm1', sessionId: 'm1', name: 'External Overwrite', role: 'Injected', instructions: 'padding-padding-padding', capabilities: [], createdAt: 1 },
        },
        padding: 'x'.repeat(256),
      }
      writeFileSync(statePath, JSON.stringify(external))
    }
  })

  rt.state.bots.m1.role = 'Our Write'
  await rt.save()
  assert.equal(overwritten, true, 'the external overwrite must land inside the post-rename flush window')
  spy.setOnDirSync(null)

  // The overwrite happened after our publish: on disk the external bytes stand.
  assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).bots.m1.name, 'External Overwrite')

  // Invariant #1: `seen` binds the file identity this host published, so the
  // external replacement is detected as an outside edit. The next required save
  // must refuse to stamp over it (ELOCKLOST) and the host adopts the external
  // state instead of silently discarding it.
  await assert.rejects(rt.save({ required: true }), { code: 'ELOCKLOST' })
  await settle(
    () => rt.state.bots.m1?.name === 'External Overwrite',
    4000,
    'the host adopting the external state.json instead of overwriting it',
  )
  assert.equal(rt.state.bots.m1?.role, 'Injected', 'the external team is adopted, not lost under our stale write')
})

test('store.js: a same-length external replacement with the mtime restored is still detected through the inode', { skip: skipOnWindows }, async (t) => {
  const cleanup = createCleanup(t)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const { rt, statePath } = storeRuntime(t, cleanup, TEAM)
  await rt.load()

  // The adversarial case behind the dev:ino stamp: an outside writer replaces
  // state.json atomically (temp + rename — a NEW inode), with content padded
  // to the exact byte length of what this host published, and restores the
  // original mtime through utimes. mtimeMs+size alone can never tell this
  // replacement apart from the host's own write; the inode can.
  const externalOfLength = (length) => {
    // Padding lives inside a string field so the result stays valid JSON at
    // every length adjustment. The base document is deliberately minimal so
    // the padding fits inside any real state.json.
    const build = (pad) => JSON.stringify({
      version: 1,
      mainBotIds: ['m1'],
      revision: 77,
      bots: {
        m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'External Same Size', instructions: pad, capabilities: [], createdAt: 1 },
      },
      rooms: {},
      exchanges: [],
      exchangeTurns: {},
      questions: {},
    })
    let body = build('')
    if (body.length > length) return undefined
    body = build('x'.repeat(length - body.length))
    return body.length === length ? body : undefined
  }

  // The replacement lands inside the post-rename flush window of the save —
  // the true race window: our rename is already published, the directory
  // flush has not completed, and the host must still not stamp the usurper as
  // its own write. The collision is crafted against the file THIS save just
  // published (it sits in state.json when the hook runs), so mtimeMs+size
  // match the host's own write exactly.
  // Pin the published temp file's mtime to an exact integer second BEFORE
  // store.js stats it so Linux ext4 nanosecond precision cannot be truncated
  // by utimesSync's microsecond double conversion when the usurper restores
  // the same mtime.
  const pinnedSec = Math.floor(Date.now() / 1000) - 5
  let pinnedTemp = false
  spy.setOnStat((path) => {
    if (!pinnedTemp && path.startsWith(`${statePath}.`) && path.endsWith('.tmp')) {
      pinnedTemp = true
      utimesSync(path, pinnedSec, pinnedSec)
    }
  })

  let replaced = false
  let targetStat
  let targetIno
  spy.setOnDirSync(async (path) => {
    if (!replaced && path === rt.home) {
      replaced = true
      const currentBytes = readFileSync(statePath, 'utf8')
      targetStat = statSync(statePath)
      targetIno = targetStat.ino
      const external = externalOfLength(Buffer.byteLength(currentBytes, 'utf8'))
      assert.ok(external !== undefined, 'the external state must be paddable to the exact published length')
      const foreign = `${statePath}.foreign-${process.pid}.tmp`
      writeFileSync(foreign, external)
      renameSync(foreign, statePath)
      // Restore the exact integer-second mtime the published file carried:
      // mtimeMs and size now collide identically across APFS, ext4, and tmpfs —
      // only dev:ino separates them.
      utimesSync(statePath, pinnedSec, pinnedSec)
    }
  })
  rt.state.bots.m1.role = 'Collision Write'
  await rt.save()
  assert.equal(pinnedTemp, true, 'our published temp file must have been pinned to an integer-second mtime')
  assert.equal(replaced, true, 'the external replacement must land inside the flush window')
  spy.setOnStat(null)
  spy.setOnDirSync(null)

  const usurper = statSync(statePath)
  assert.equal(usurper.size, targetStat.size, 'the replacement collides on size')
  assert.equal(usurper.mtimeMs, targetStat.mtimeMs, 'the replacement collides on mtime — only the inode can discriminate')
  assert.notEqual(usurper.ino, targetIno, 'the replacement is a different inode')
  assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).bots.m1.role, 'External Same Size')

  // seen stamps dev:ino of the file this host published: the collision-proof
  // replacement is an outside edit and the required save must refuse to
  // trample it, adopting instead of overwriting.
  await assert.rejects(rt.save({ required: true }), { code: 'ELOCKLOST' })
  await settle(
    () => rt.state.bots.m1?.role === 'External Same Size',
    4000,
    'the host adopting the external same-size replacement',
  )
})

// Cross-platform platform fact the pre-rename stamp relies on: rename(2)
// preserves the file's dev, inode, mtime and size — only ctime may change.
// Where the filesystem reports real inode numbers, dev:ino must survive the
// rename exactly; where inodes are synthesized as 0 (some Windows volumes),
// mtimeMs and size still carry the stamp.
test('platform fact: rename preserves dev:ino, mtimeMs and size of the moved file', async (t) => {
  const cleanup = createCleanup(t)
  const home = cleanup.dir('ds-bot-csd-rename-')
  const src = join(home, 'probe.tmp')
  const dst = join(home, 'probe.json')
  writeFileSync(src, '{"probe":true}')
  const before = statSync(src)
  renameSync(src, dst)
  const after = statSync(dst)
  assert.equal(after.dev, before.dev, 'the device id survives the rename')
  if (before.ino !== 0) {
    assert.equal(after.ino, before.ino, 'the inode survives the rename wherever real inode numbers exist')
  }
  assert.equal(after.mtimeMs, before.mtimeMs, 'the mtime survives the rename')
  assert.equal(after.size, before.size, 'the size survives the rename')
})

// P1-3 regression: an IN-PLACE external overwrite of state.json inside the
// post-rename window shares the inode with the file this host published, so a
// post-rename re-stat of statePath cannot tell it apart from the host's own
// write. Recording the pre-rename temp-file stamp (never refreshed from
// statePath) makes the overwrite visible as an mtime/size change instead —
// the next required save must refuse to trample it with ELOCKLOST.
test('store.js: an in-place external overwrite right after the rename is never adopted as our own write', async (t) => {
  const cleanup = createCleanup(t)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const { rt, statePath } = storeRuntime(t, cleanup, TEAM)
  await rt.load()

  // The overwrite lands in the exact post-rename race window: the rename of
  // THIS save's temp file onto state.json has completed, and no continuation
  // of the write has run yet. writeFileSync(statePath) truncates in place —
  // same dev:ino, new mtimeMs/size — the one overwrite shape a post-rename
  // re-stat of statePath would have stamped as the host's own write.
  let overwritten = false
  spy.setOnRename((src, dst) => {
    if (!overwritten && dst === statePath) {
      overwritten = true
      const external = {
        ...TEAM,
        revision: 55,
        bots: {
          m1: { id: 'm1', sessionId: 'm1', name: 'In-Place Overwrite', role: 'Injected', instructions: 'in-place-padding-in-place-padding', capabilities: [], createdAt: 1 },
        },
        padding: 'y'.repeat(512),
      }
      writeFileSync(statePath, JSON.stringify(external))
    }
  })

  rt.state.bots.m1.role = 'Our Write'
  await rt.save()
  assert.equal(overwritten, true, 'the in-place overwrite must land inside the post-rename race window')
  spy.setOnRename(null)

  const onDisk = JSON.parse(readFileSync(statePath, 'utf8'))
  assert.equal(onDisk.bots.m1.name, 'In-Place Overwrite', 'the external bytes are what the disk carries')

  // seen names the pre-rename temp file's stamp, so the in-place overwrite —
  // same inode, changed mtime/size — is an external change: the next required
  // save must refuse to overwrite it (ELOCKLOST) and the host adopts the
  // external state instead of silently discarding it.
  await assert.rejects(rt.save({ required: true }), { code: 'ELOCKLOST' })
  await settle(
    () => rt.state.bots.m1?.name === 'In-Place Overwrite',
    4000,
    'the host adopting the external in-place overwrite instead of overwriting it',
  )
  assert.equal(rt.state.bots.m1?.role, 'Injected', 'the external team is adopted, not trampled')
})

test('store.js: a failed stat of the flushed temp file rejects the write before anything is published', async (t) => {
  const cleanup = createCleanup(t)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const { rt, statePath } = storeRuntime(t, cleanup, TEAM)
  await rt.load()
  await rt.save()
  const original = readFileSync(statePath, 'utf8')

  // stat(temp) failing must NOT fall back to re-statting statePath after the
  // rename: that fallback reopens exactly the race window the pre-rename stamp
  // exists to close. The write fails instead, before the rename — nothing is
  // published and the error keeps its honest "never written" meaning.
  let injected = false
  spy.setOnStat((path) => {
    if (!injected && path.endsWith('.tmp')) {
      injected = true
      throw EIO()
    }
  })
  rt.state.bots.m1.role = 'Never Written'
  spy.clear()
  await assert.rejects(rt.save({ required: true }), { code: 'EIO' })
  assert.equal(injected, true, 'the injected stat failure must actually have fired')
  spy.setOnStat(null)

  assert.equal(readFileSync(statePath, 'utf8'), original, 'the saved file is untouched: the write never published')
  assert.equal(
    spy.events.some(e => (e.op === 'rename' || e.op === 'renameSync') && e.dst === statePath),
    false,
    'no rename of the failed write ever ran',
  )
  assert.equal(
    fs.readdirSync(rt.home).some(entry => entry.endsWith('.tmp')),
    false,
    'the temp file of the rejected write is cleaned up',
  )

  // The host is not wedged: with the fault cleared the same save lands.
  await rt.save({ required: true })
  assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).bots.m1.role, 'Never Written')
})

// --- phone.js: phone.json -----------------------------------------------------

function openDesk(home) {
  const ctx = fakeContext()
  const warnings = []
  ctx.logger = { warn: (...args) => warnings.push(args), info() {} }
  ctx.workspaceRegistry = { get: () => undefined, list: () => [] }
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (route) => { ctx.route = route; return register(route) }
  const rt = apply(ctx, { home, github: false })
  const call = async (endpoint, payload) => (await (await ctx.route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))).json())
  return { ctx, rt, call, warnings }
}

async function until(read, check) {
  for (let tries = 0; tries < 200; tries += 1) {
    const value = await read()
    if (check(value)) return value
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error('timed out')
}

function phoneClient(offer, hello, keys = generateKeyPair(), token = randomToken()) {
  const self = { deviceId: deviceIdFor(keys.publicKey), ...keys }
  const transport = new RelayTransport(offer.server, { deviceId: self.deviceId, identityKey: self.publicKey, accessToken: token, targetDeviceId: offer.hostDeviceId })
  const secure = new SecureTransport(transport, self, { deviceId: offer.hostDeviceId, identityKey: offer.hostKey }, { hello, handshakeTimeoutMs: 2_000 })
  const client = new RpcClient(secure, 5_000)
  return { client, keys, token }
}

async function pairPhone(t, home, cleanup) {
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const desk = openDesk(home)
  // The runtime disposers MUST be registered through the shared cleanup:
  // its single t.after runs disposers first and removes the temp directories
  // last. Bare t.after hooks here would run FIFO — possibly AFTER the cleanup
  // hook — and the removal would reap the home directory out from under the
  // still-running phone runtime, which recreates entries mid-delete.
  cleanup.dispose(async () => { await desk.ctx.dispose() })
  await desk.call('phone-set', { server: relay.url, on: true })
  await until(() => desk.call('state', {}), state => state.value.phone.status === 'online')
  const paired = await desk.call('phone-pair', {})
  const offer = parsePairingUri(paired.value.pairing.uri)
  const link = phoneClient(offer, { pairingCode: offer.code, name: 'Pixel' })
  await link.client.connect()
  cleanup.dispose(async () => { await link.client.close().catch(() => {}) })
  return { desk, offer, link }
}

test('phone.js: phone.json publishes flushed bytes through an atomic rename plus a directory fsync, keeping 0600', async (t) => {
  const cleanup = createCleanup(t)
  const home = cleanup.dir('ds-bot-csd-phone-')
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const desk = openDesk(home)
  cleanup.dispose(async () => { await desk.ctx.dispose() })

  await desk.call('phone-set', { server: relay.url, on: false })

  const target = join(home, 'phone.json')
  assertPublishOrder(spy.events, {
    tmpSuffix: '.tmp',
    target,
    dir: home,
    syncOp: e => e.flags === 'r' || e.flags === undefined,
  })
  const write = spy.events.find(e => e.op === 'writeFileSync' && e.path.endsWith('.tmp'))
  assert.equal(write.isBuffer, true, 'the flushed write goes through writeFileFlushedSync (Buffer payload, real fsync)')
  assert.equal(write.mode, 0o600, 'the temp file is created with private 0600 permissions')
  if (process.platform !== 'win32') {
    assert.equal(statSync(target).mode & 0o777, 0o600, 'the published phone.json keeps private 0600 permissions')
  }
})

test('phone.js: revoking a phone drops its live tunnel when the post-publish directory fsync fails — and the revocation stays owed and retryable', { skip: skipOnWindows }, async (t) => {
  const cleanup = createCleanup(t)
  const home = cleanup.dir('ds-bot-csd-phone-')
  const { desk, link, offer } = await pairPhone(t, home, cleanup)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const listed = (await desk.call('state', {})).value.phone
  assert.equal(listed.phones.length, 1)
  const deviceId = listed.phones[0].id

  // Inject EIO into the SYNC directory fsync only (the syncDirRequiredSync
  // barrier inside phone.js write()); the store's async path uses fsp.open
  // and is untouched. A revocation write is a strict durability barrier: the
  // rename already published the memory state atomically, but reporting
  // success before the directory entry is proven durable would hide the
  // power-loss window in which the pre-revocation phone.json comes back and
  // RE-GRANTS the revoked device access — so the failure must surface, the
  // revocation must stay visible and retryable, and the retry state must
  // never clear ahead of the proven flush.
  let fired = 0
  let failDir = true
  spy.setOnSyncOpen((path, flags) => {
    if (failDir && path === home && flags === 'r') {
      fired += 1
      throw EIO()
    }
  })

  const closed = new Promise(resolve => link.client.onClose(resolve))
  const removed = await desk.call('phone-remove', { id: deviceId })
  assert.ok(fired >= 1, 'the injected directory fsync failure must actually have fired')

  // Invariant #3: the revocation is already published atomically, so the
  // endpoint surfaces the unproven durability as a retryable failure — never
  // a silent success — while the paired device is gone from memory and disk
  // and the live tunnel is cut regardless of the flush failure.
  assert.equal(removed.ok, false, `an unproven revocation durability must surface, never report success: ${JSON.stringify(removed)}`)
  await closed
  const onDisk = JSON.parse(readFileSync(join(home, 'phone.json'), 'utf8'))
  assert.deepEqual(onDisk.devices, [], 'the revocation is published atomically: memory and the on-disk bytes agree')

  // The retry state was NOT cleared before the proven flush: the revoked
  // device stays visible (disconnected, revoking) so the user can retry the
  // removal exactly like a first one — the pre-revocation phone.json a power
  // loss could resurrect stays fenced behind a visible, retryable debt.
  const owed = (await desk.call('state', {})).value.phone.phones
  assert.equal(owed.length, 1, 'the revoked device stays listed while its durability is unproven')
  assert.equal(owed[0].id, deviceId)
  assert.equal(owed[0].connected, false, 'the revoked device is disconnected')
  assert.equal(owed[0].revoking, true, 'the revoked device is marked as revoking while the debt is owed')
  // The revoked device cannot reconnect either: memory and disk agree.
  await assert.rejects(phoneClient(offer, {}, link.keys, link.token).client.connect(), { code: 'NOT_PAIRED' })

  // The retry — flush healthy again — proves the rename durable, settles the
  // debt and reports success: the device leaves the list only NOW.
  failDir = false
  const retried = await desk.call('phone-remove', { id: deviceId })
  spy.setOnSyncOpen(null)
  assert.equal(retried.error, undefined, `the retry of the owed revocation succeeds behind the proven flush: ${JSON.stringify(retried.error)}`)
  assert.deepEqual(retried.value.phones, [], 'the device leaves the list once the revocation is durably proven')
  assert.deepEqual((await desk.call('state', {})).value.phone.phones, [], 'nothing is owed anymore: the list no longer carries the device')
})

test('phone.js: revoking a phone still drops its live tunnel when the pre-publish write itself fails', async (t) => {
  const cleanup = createCleanup(t)
  const home = cleanup.dir('ds-bot-csd-phone-')
  const { desk, link } = await pairPhone(t, home, cleanup)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const listed = (await desk.call('state', {})).value.phone
  const deviceId = listed.phones[0].id

  // Inject EIO into the temp write itself: the publish never happens, the error
  // must surface — but the tunnel must drop all the same.
  let injected = false
  spy.setOnWriteFileSync((path) => {
    if (!injected && path.endsWith('.tmp')) {
      injected = true
      throw EIO()
    }
  })
  const closed = new Promise(resolve => link.client.onClose(resolve))
  const removed = await desk.call('phone-remove', { id: deviceId })
  spy.setOnWriteFileSync(null)
  assert.equal(injected, true, 'the injected write failure must actually have fired')

  assert.equal(removed.ok, false, 'a pre-publish write failure must surface as an endpoint error, never a silent half-write')
  // Invariant #3: the security operation does not depend on the disk flush.
  await closed
  // The device is out of the in-memory registry even though the disk write
  // failed — but it must stay VISIBLE in the device list (disconnected) so
  // the revocation stays retryable from the UI exactly like a first removal,
  // instead of hiding the retry behind a restart hazard.
  const owed = (await desk.call('state', {})).value.phone.phones
  assert.equal(owed.length, 1, 'the revoked device stays listed while its persistence is owed')
  assert.equal(owed[0].id, deviceId)
  assert.equal(owed[0].connected, false, 'the revoked device is disconnected')
})

test('phone.js: a revocation whose disk write failed can be retried — the owed persistence is not lost', async (t) => {
  const cleanup = createCleanup(t)
  const home = cleanup.dir('ds-bot-csd-phone-')
  const { desk, link, offer } = await pairPhone(t, home, cleanup)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const listed = (await desk.call('state', {})).value.phone
  const deviceId = listed.phones[0].id

  // The first revoke hits a broken disk write: the device leaves memory and its
  // tunnel drops, but the pre-failure phone.json still carries it — a restart
  // here would re-pair the device. The revocation must stay retryable instead
  // of dead-ending on "not paired".
  let failWrites = true
  spy.setOnWriteFileSync((path) => {
    if (failWrites && path.endsWith('.tmp')) throw EIO()
  })
  const closed = new Promise(resolve => link.client.onClose(resolve))
  const first = await desk.call('phone-remove', { id: deviceId })
  assert.equal(first.ok, false, 'the first revoke surfaces the disk failure')
  await closed
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'phone.json'), 'utf8')).devices.map(d => d.deviceId), [deviceId],
    'the pre-failure phone.json still carries the device — the exact restart hazard the retry exists for')

  // The security and reachability invariants while the persistence is owed:
  // the device is disconnected and BLOCKED from reconnecting (it is out of
  // the registry for real) — and it stays VISIBLE in the device list, so the
  // user can retry the removal exactly like a first one instead of the retry
  // disappearing behind a refresh.
  const owedList = (await desk.call('state', {})).value.phone.phones
  assert.equal(owedList.length, 1, 'the revoked device stays listed while its persistence is owed')
  assert.equal(owedList[0].id, deviceId)
  assert.equal(owedList[0].connected, false, 'the revoked device stays disconnected')
  await assert.rejects(phoneClient(offer, {}, link.keys, link.token).client.connect(), { code: 'NOT_PAIRED' },
    'the revoked device cannot reconnect while its persistence is owed — visible must never mean usable')

  // A retry while the disk is still broken fails again, still without lying
  // about pairing state, and keeps the security properties.
  const second = await desk.call('phone-remove', { id: deviceId })
  assert.equal(second.ok, false, 'the retry surfaces the still-failing write instead of reporting not-paired')
  const stillListed = (await desk.call('state', {})).value.phone.phones
  assert.equal(stillListed.length, 1, 'the device stays listed (and retryable) through every failed write')
  assert.equal(stillListed[0].connected, false, 'the device stays revoked and disconnected through every failed write')

  // Once the write can land, the retry persists the revocation for real.
  failWrites = false
  const third = await desk.call('phone-remove', { id: deviceId })
  spy.setOnWriteFileSync(null)
  assert.equal(third.error, undefined, `the retry of the owed revocation succeeds: ${JSON.stringify(third.error)}`)
  assert.deepEqual(third.value.phones, [], 'the device leaves the list once the revocation is durably persisted')
  assert.deepEqual((await desk.call('state', {})).value.phone.phones, [], 'nothing is owed anymore: the list no longer carries the device')
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'phone.json'), 'utf8')).devices, [],
    'the retried write persists the revocation — a restart no longer re-pairs the device')

  // And a further remove of the same id is honestly "not paired" again, now
  // that nothing is owed.
  const fourth = await desk.call('phone-remove', { id: deviceId })
  assert.equal(fourth.ok, false)
  assert.match(String(fourth.error?.message ?? ''), /not paired/i)
})

// --- cloud-auth.js: cloud-auth.json -------------------------------------------

function cloudAuthRuntime(t, cleanup, { seed } = {}) {
  const home = cleanup.dir('ds-bot-csd-auth-')
  if (seed !== undefined) writeFileSync(join(home, 'cloud-auth.json'), JSON.stringify(seed))
  const warnings = []
  const secretBag = new Map()
  const cleanups = []
  const rt = {
    home,
    config: {},
    ctx: { effect: (fn) => { cleanups.push(fn()) } },
    state: { revision: 1 },
    warn: (...args) => warnings.push(args),
    notifyLive: () => {},
    loadSecrets: async () => {},
    secretValue: (name) => secretBag.get(name),
    secretEndpoint: async (endpoint, body) => {
      if (endpoint === 'secret-set') secretBag.set(body.name, body.value)
      if (endpoint === 'secret-delete') secretBag.delete(body.name)
    },
  }
  installCloudAuth(rt)
  cleanup.dispose(async () => { for (const stop of cleanups) await stop?.() })
  return { rt, home, warnings, secretBag }
}

test('cloud-auth.js: cloud-auth.json publishes flushed bytes atomically with a directory fsync, keeping 0600', async (t) => {
  const cleanup = createCleanup(t)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const { rt, home, secretBag } = cloudAuthRuntime(t, cleanup, {
    seed: { issuer: 'https://auth.example.test', user: { id: 'u1', displayName: 'Tester' }, updatedAt: 1 },
  })
  secretBag.set('CLOUD_AUTH_REFRESH_TOKEN', 'dsbr_test')
  spy.clear()

  await rt.cloudAuthEndpoint('cloud-auth-signout')

  const target = join(home, 'cloud-auth.json')
  assertPublishOrder(spy.events, {
    tmpSuffix: '.tmp',
    target,
    dir: home,
    syncOp: e => e.flags === 'r' || e.flags === undefined,
  })
  const write = spy.events.find(e => e.op === 'writeFileSync' && e.path.endsWith('.tmp'))
  assert.equal(write.isBuffer, true, 'the flushed write goes through writeFileFlushedSync (Buffer payload, real fsync)')
  assert.equal(write.mode, 0o600, 'the temp file is written with private 0600 permissions')
  if (process.platform !== 'win32') {
    assert.equal(statSync(target).mode & 0o777, 0o600, 'the published cloud-auth.json keeps private 0600 permissions')
  }
  const onDisk = JSON.parse(readFileSync(target, 'utf8'))
  assert.equal(onDisk.user, undefined, 'the sign-out removed the user from disk')
  assert.equal(secretBag.has('CLOUD_AUTH_REFRESH_TOKEN'), false)
})

test('cloud-auth.js: a directory-fsync failure after the publish neither rejects nor undoes the sign-out', { skip: skipOnWindows }, async (t) => {
  const cleanup = createCleanup(t)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const { rt, home, warnings } = cloudAuthRuntime(t, cleanup, {
    seed: { issuer: 'https://auth.example.test', user: { id: 'u1', displayName: 'Tester' }, updatedAt: 1 },
  })

  let injected = false
  spy.setOnSyncOpen((path, flags) => {
    if (!injected && path === home && flags === 'r') {
      injected = true
      throw EIO()
    }
  })
  const view = await rt.cloudAuthEndpoint('cloud-auth-signout')
  spy.setOnSyncOpen(null)

  assert.equal(injected, true, 'the injected directory fsync failure must actually have fired')
  assert.equal(view.signedIn, false, 'the sign-out completes: the publish already landed atomically')
  const onDisk = JSON.parse(readFileSync(join(home, 'cloud-auth.json'), 'utf8'))
  assert.equal(onDisk.user, undefined)
  assert.ok(
    warnings.some(args => args.map(String).join(' ').includes('cloud-auth.json')),
    'a durability warning names cloud-auth.json instead of failing the sign-out',
  )
})

// --- handoffs.js: handoff-results ---------------------------------------------

function handoffsRuntime(t, cleanup) {
  const home = cleanup.dir('ds-bot-csd-handoff-')
  const warnings = []
  const ctx = fakeContext()
  ctx.logger = { warn: (...args) => warnings.push(args), info() {} }
  const rt = {
    ctx,
    home,
    state: { bots: {}, rooms: {} },
    readOnly: () => undefined,
    warn: (...args) => warnings.push(args),
  }
  installHandoffs(rt)
  cleanup.dispose(async () => { await ctx.dispose() })
  return { rt, home, warnings }
}

test('handoffs.js: large result files publish flushed bytes atomically with a directory fsync and 0600', async (t) => {
  const cleanup = createCleanup(t)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const { rt, home } = handoffsRuntime(t, cleanup)
  const body = `result-body-${'r'.repeat(TEXT_KEPT + 128)}`
  spy.clear()

  const name = rt.keepResultFile('w-test', body)
  assert.equal(name, 'w-test.txt')

  const dir = join(home, 'handoff-results')
  assertPublishOrder(spy.events, {
    tmpSuffix: '.tmp',
    target: join(dir, 'w-test.txt'),
    dir,
    syncOp: e => e.flags === 'r' || e.flags === undefined,
  })
  const write = spy.events.find(e => e.op === 'writeFileSync' && e.path.endsWith('.tmp'))
  assert.equal(write.isBuffer, true, 'the flushed write goes through writeFileFlushedSync (Buffer payload, real fsync)')
  assert.equal(write.mode, 0o600, 'result bodies are user content: the temp file is created private, never 0644')
  assert.equal(readFileSync(join(dir, 'w-test.txt'), 'utf8'), body, 'the whole result survives on disk')
  if (process.platform !== 'win32') {
    assert.equal(statSync(join(dir, 'w-test.txt')).mode & 0o777, 0o600, 'the published result file keeps private permissions')
  }
})

test('handoffs.js: the first creation of handoff-results/ flushes its parent directory, later writes do not repeat it', { skip: skipOnWindows }, async (t) => {
  const cleanup = createCleanup(t)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const { rt, home } = handoffsRuntime(t, cleanup)
  const body = `result-body-${'r'.repeat(TEXT_KEPT + 128)}`
  spy.clear()

  rt.keepResultFile('w-first', body)

  // The new handoff-results/ entry lives in rt.home: without this flush a
  // power loss after the file's own durable publish can lose the whole
  // directory and every result inside it, while the coordination row's
  // resultRef still points there.
  const homeFsync = spy.events.find(e => e.op === 'fsyncSync' && e.path === home)
  assert.ok(homeFsync !== undefined, 'the parent directory rt.home must be fsynced when handoff-results/ is first created')
  const resultsFsync = spy.events.find(e => e.op === 'fsyncSync' && e.path === join(home, 'handoff-results'))
  assert.ok(resultsFsync !== undefined, 'the results directory itself is fsynced after the rename')

  spy.clear()
  rt.keepResultFile('w-second', body)
  assert.equal(
    spy.events.some(e => e.op === 'fsyncSync' && e.path === home),
    false,
    'an already-existing results directory does not pay the parent flush again',
  )
  assert.ok(
    spy.events.some(e => e.op === 'fsyncSync' && e.path === join(home, 'handoff-results')),
    'the results directory flush still covers every rename',
  )
})

// P1-4 regression (a): a failed parent-chain flush is owed, not lost. The
// first write hits EIO flushing rt.home, so rt.home is never marked as
// flushed; the next write — which creates nothing new — must retry the
// rt.home flush, and once the fault clears the flush genuinely lands.
test('handoffs.js: a failed parent flush of the results directory is retried by the next write', { skip: skipOnWindows }, async (t) => {
  const cleanup = createCleanup(t)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const { rt, home, warnings } = handoffsRuntime(t, cleanup)
  const body = `result-body-${'r'.repeat(TEXT_KEPT + 128)}`
  spy.clear()

  let failHome = true
  spy.setOnSyncOpen((path, flags) => {
    if (failHome && path === home && flags === 'r') throw EIO()
  })
  const first = rt.keepResultFile('w-retry-flush', body)
  assert.equal(first, 'w-retry-flush.txt', 'the write still completes: the chain flush is owed, not a precondition')
  assert.equal(
    spy.events.some(e => e.op === 'fsyncSync' && e.path === home),
    false,
    'the injected failure means rt.home was never really fsynced',
  )
  assert.ok(
    warnings.some(args => args.map(String).join(' ').includes('handoff-results')),
    'the owed flush warns instead of failing silently',
  )
  spy.clear()

  // The retry happens without any new directory creation: the second write
  // re-proves rt.home because it was never marked as flushed.
  failHome = false
  rt.keepResultFile('w-retry-flush-2', body)
  spy.setOnSyncOpen(null)
  assert.ok(
    spy.events.some(e => e.op === 'fsyncSync' && e.path === home),
    'the second write retries the rt.home flush and it lands once the fault clears',
  )

  // And once the chain is proven, a further write does not pay it again.
  spy.clear()
  rt.keepResultFile('w-retry-flush-3', body)
  assert.equal(
    spy.events.some(e => e.op === 'fsyncSync' && e.path === home),
    false,
    'an already-proven parent chain is not re-flushed on every write',
  )
})

// P1-4 regression (b): a recursive mkdir that creates several nested levels
// must flush EVERY ancestor that gained an entry — the outermost created
// directory's own parent included — not just rt.home.
test('handoffs.js: recursive multi-level creation flushes every newly created ancestor chain link', { skip: skipOnWindows }, async (t) => {
  const cleanup = createCleanup(t)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const outer = cleanup.dir('ds-bot-csd-nested-')
  const mid = join(outer, 'mid')
  const home = join(mid, 'home')
  const warnings = []
  const ctx = fakeContext()
  ctx.logger = { warn: (...args) => warnings.push(args), info() {} }
  const rt = {
    ctx,
    home,
    state: { bots: {}, rooms: {} },
    readOnly: () => undefined,
    warn: (...args) => warnings.push(args),
  }
  installHandoffs(rt)
  cleanup.dispose(async () => { await ctx.dispose() })
  const body = `result-body-${'r'.repeat(TEXT_KEPT + 128)}`
  spy.clear()

  const name = rt.keepResultFile('w-nested', body)
  assert.equal(name, 'w-nested.txt')

  // mkdir created outer/mid first, then mid/home, then mid/home/handoff-results:
  //   - mid/home/handoff-results' entry lives in mid/home
  //   - mid/home's entry lives in outer/mid
  //   - outer/mid's entry lives in outer
  // Every one of those parents must be fsynced before the file publish.
  const fsynced = spy.events.filter(e => e.op === 'fsyncSync').map(e => e.path)
  assert.ok(fsynced.includes(home), 'rt.home is fsynced: it holds the handoff-results entry')
  assert.ok(fsynced.includes(mid), 'the intermediate parent is fsynced: it holds the rt.home entry')
  assert.ok(fsynced.includes(outer), 'the outermost new directory\'s parent is fsynced: it holds its entry')
  assert.ok(fsynced.includes(join(home, 'handoff-results')), 'the results directory itself is fsynced after the rename')
})

// P1-2 regression: a recursive mkdir that creates several nested levels must
// RETRY the flush of an intermediate ancestor whose fsync failed on the first
// write. The naive candidate chain — derived from what THIS write's mkdir
// created — shrinks to rt.home alone on the second write (nothing new gets
// created), so without per-directory debt tracking the failed intermediate
// flush is dropped forever: the outer directory proves the intermediate
// entry, but the intermediate itself never proves the rt.home entry, and a
// power loss can lose rt.home and the whole results chain inside it.
test('handoffs.js: a failed intermediate ancestor flush of recursive creation is retried by the next write', { skip: skipOnWindows }, async (t) => {
  const cleanup = createCleanup(t)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const outer = cleanup.dir('ds-bot-csd-nested-')
  const mid = join(outer, 'mid')
  const home = join(mid, 'home')
  const warnings = []
  const ctx = fakeContext()
  ctx.logger = { warn: (...args) => warnings.push(args), info() {} }
  const rt = {
    ctx,
    home,
    state: { bots: {}, rooms: {} },
    readOnly: () => undefined,
    warn: (...args) => warnings.push(args),
  }
  installHandoffs(rt)
  cleanup.dispose(async () => { await ctx.dispose() })
  const body = `result-body-${'r'.repeat(TEXT_KEPT + 128)}`

  // Write #1: the recursive mkdir creates outer/mid, mid/home and
  // mid/home/handoff-results in one pass. The intermediate ancestor outer/mid
  // — the directory whose own fsync is the proof of the mid/home entry —
  // fails exactly once with EIO, while the flushes of mid/home and outer
  // still land. mkdir created them either way, so every other chain link is
  // proven except mid.
  let failMid = true
  spy.setOnSyncOpen((path, flags) => {
    if (failMid && path === mid && flags === 'r') {
      throw EIO()
    }
  })
  const first = rt.keepResultFile('w-mid-retry', body)
  assert.equal(first, 'w-mid-retry.txt', 'the write completes: the chain flush is owed, not a precondition')
  const firstFsynced = spy.events.filter(e => e.op === 'fsyncSync').map(e => e.path)
  assert.ok(firstFsynced.includes(home), 'rt.home itself is fsynced on the first write')
  assert.ok(firstFsynced.includes(outer), 'the outer parent is fsynced on the first write')
  assert.ok(!firstFsynced.includes(mid), 'the injected failure means the intermediate ancestor was never really fsynced')
  assert.ok(
    warnings.some(args => args.map(String).join(' ').includes('handoff-results')),
    'the owed flush warns instead of failing silently',
  )
  spy.clear()

  // Write #2: mkdir creates NOTHING new (every level already exists), so the
  // candidate chain derived from this write is rt.home alone. The flush of
  // the intermediate ancestor mid must still be retried — the debt is owed
  // per directory, never re-derived from the mkdir result — and it lands now
  // that the fault cleared. rt.home, already proven on write #1, must NOT
  // pay the flush again.
  failMid = false
  rt.keepResultFile('w-mid-retry-2', body)
  assert.ok(
    spy.events.some(e => e.op === 'fsyncSync' && e.path === mid),
    'the second write retries and lands the intermediate ancestor flush the first write owed',
  )
  assert.equal(
    spy.events.some(e => e.op === 'fsyncSync' && e.path === home),
    false,
    'an already-proven chain link is not re-flushed by the retry write',
  )
  spy.clear()

  // Write #3: with every chain link proven, nothing is re-flushed at all.
  rt.keepResultFile('w-mid-retry-3', body)
  spy.setOnSyncOpen(null)
  assert.equal(
    spy.events.some(e => e.op === 'fsyncSync' && e.path === mid),
    false,
    'a proven intermediate ancestor is not flushed on every write',
  )
  assert.equal(
    spy.events.some(e => e.op === 'fsyncSync' && e.path === home),
    false,
    'a proven parent chain stays proven',
  )
})

// R4 P1 regression (a): host restart after an intermediate ancestor fsync failure
// must still re-prove that intermediate ancestor on the new host's first write,
// even though mkdirSync creates nothing new and in-memory debt started empty.
test('handoffs.js: host restart after intermediate ancestor fsync failure re-proves the full ancestor chain', { skip: skipOnWindows }, async (t) => {
  const cleanup = createCleanup(t)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const outer = cleanup.dir('ds-bot-csd-restart-')
  const mid = join(outer, 'mid')
  const home = join(mid, 'home')
  const body = `result-body-${'r'.repeat(TEXT_KEPT + 128)}`

  // Host #1: creates outer/mid/home/handoff-results, but mid fails fsync with EIO.
  const ctx1 = fakeContext()
  const warnings1 = []
  ctx1.logger = { warn: (...args) => warnings1.push(args), info() {} }
  const rt1 = { ctx: ctx1, home, state: { bots: {}, rooms: {} }, readOnly: () => undefined, warn: (...args) => warnings1.push(args) }
  installHandoffs(rt1)
  let failMid = true
  spy.setOnSyncOpen((path, flags) => {
    if (failMid && path === mid && flags === 'r') throw EIO()
  })
  assert.equal(rt1.keepResultFile('w-restart-1', body), 'w-restart-1.txt')
  assert.equal(spy.events.some(e => e.op === 'fsyncSync' && e.path === mid), false)
  await ctx1.dispose()

  // Host #2 (fresh process/host instance with empty in-memory syncedDirs):
  // fault cleared; first write must still flush mid even though mkdirSync returns undefined.
  spy.clear()
  failMid = false
  spy.setOnSyncOpen(null)
  const ctx2 = fakeContext()
  const warnings2 = []
  ctx2.logger = { warn: (...args) => warnings2.push(args), info() {} }
  const rt2 = { ctx: ctx2, home, state: { bots: {}, rooms: {} }, readOnly: () => undefined, warn: (...args) => warnings2.push(args) }
  installHandoffs(rt2)
  cleanup.dispose(async () => { await ctx2.dispose() })
  assert.equal(rt2.keepResultFile('w-restart-2', body), 'w-restart-2.txt')
  assert.ok(
    spy.events.some(e => e.op === 'fsyncSync' && e.path === mid),
    'restarted host must fsync the intermediate ancestor on its first write',
  )
  // Second write in Host #2 does not repeat mid now that it is proven.
  spy.clear()
  assert.equal(rt2.keepResultFile('w-restart-3', body), 'w-restart-3.txt')
  assert.equal(spy.events.some(e => e.op === 'fsyncSync' && e.path === mid), false)
})

// R4 P1 regression (b): partial recursive mkdirSync that creates outer/mid and
// then throws before home/handoff-results must still flush outer (the parent of
// the partially-created mid) when a same-host retry succeeds — even AFTER the
// host already warmed up and proved outer earlier (so cold-start ancestor seeding
// cannot mask a missing pre-mkdir deepestExisting record).
test('handoffs.js: partial recursive mkdirSync failure still flushes parent of partially-created dirs on retry', { skip: skipOnWindows }, async (t) => {
  const cleanup = createCleanup(t)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const outer = cleanup.dir('ds-bot-csd-partial-')
  const mid = join(outer, 'mid')
  const home = join(mid, 'home')
  const resultsDir = join(home, 'handoff-results')
  const warnings = []
  const ctx = fakeContext()
  ctx.logger = { warn: (...args) => warnings.push(args), info() {} }
  const rt = { ctx, home, state: { bots: {}, rooms: {} }, readOnly: () => undefined, warn: (...args) => warnings.push(args) }
  installHandoffs(rt)
  cleanup.dispose(async () => { await ctx.dispose() })
  const body = `result-body-${'r'.repeat(TEXT_KEPT + 128)}`

  // Warm write #0: proves the initial ancestor chain (including outer) so
  // ancestorChainSeeded is already true and outer is already in syncedDirs.
  assert.equal(rt.keepResultFile('w-partial-0', body), 'w-partial-0.txt')
  rmSync(mid, { recursive: true, force: true })
  spy.clear()

  // Attempt #1: mkdirSync partially creates outer/mid, then fails before home/handoff-results.
  let failPartial = true
  spy.setOnMkdirSync((path, options, origMkdirSync) => {
    if (failPartial && path === resultsDir) {
      failPartial = false
      origMkdirSync(mid, { recursive: true })
      throw EIO()
    }
    return origMkdirSync(path, options)
  })
  assert.equal(rt.keepResultFile('w-partial-1', body), undefined, 'failed mkdir returns undefined')
  spy.setOnMkdirSync(null)
  spy.clear()

  // Attempt #2 (same host): mkdirSync only creates home + handoff-results (mid already exists),
  // yet outer (parent of partially-created mid), mid, and home must ALL be fsynced.
  assert.equal(rt.keepResultFile('w-partial-2', body), 'w-partial-2.txt')
  const fsynced = spy.events.filter(e => e.op === 'fsyncSync').map(e => e.path)
  assert.ok(fsynced.includes(outer), 'retry must flush outer (parent of partially-created mid)')
  assert.ok(fsynced.includes(mid), 'retry must flush partially-created mid')
  assert.ok(fsynced.includes(home), 'retry must flush rt.home')
  assert.ok(fsynced.includes(resultsDir), 'retry must flush handoff-results itself')
})

// R5/R6 P1 regression: a parent directory that allows mkdir (0o300) but refuses
// read-only open for fsync (real OS EACCES) must warn (naming the directory and
// EACCES) and stay owed — both in the same process AND across a cold host
// restart while EACCES persists — so restoring permissions causes the next
// write to retry and fsync it.
test('handoffs.js: EACCES on a parent directory warns and retries across restart once permissions recover', { skip: skipOnWindows || process.getuid?.() === 0 }, async (t) => {
  const cleanup = createCleanup(t)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const outer = cleanup.dir('ds-bot-csd-eacces-')
  const mid = join(outer, 'mid')
  const home = join(mid, 'home')
  mkdirSync(mid, { mode: 0o755 })
  chmodSync(mid, 0o300)
  cleanup.dispose(() => {
    try { chmodSync(mid, 0o755) } catch {}
  })
  const warnings1 = []
  const ctx1 = fakeContext()
  ctx1.logger = { warn: (...args) => warnings1.push(args), info() {} }
  const rt1 = { ctx: ctx1, home, state: { bots: {}, rooms: {} }, readOnly: () => undefined, warn: (...args) => warnings1.push(args) }
  installHandoffs(rt1)
  cleanup.dispose(async () => { await ctx1.dispose() })
  const body = `result-body-${'r'.repeat(TEXT_KEPT + 128)}`
  spy.clear()

  const hasMidEaccesWarn = list => list.some((args) => {
    const line = args.map(a => (a instanceof Error ? `${a.code ?? ''} ${a.message}` : String(a))).join(' ')
    return line.includes(mid) && line.includes('EACCES')
  })

  // Write #1 (Host #1): mkdir creates mid/home and mid/home/handoff-results under
  // mid (0o300), but openSync(mid, 'r') fails with real EACCES — must warn with
  // mid + EACCES and keep mid owed.
  assert.equal(rt1.keepResultFile('w-eacces-1', body), 'w-eacces-1.txt')
  assert.equal(spy.events.some(e => e.op === 'fsyncSync' && e.path === mid), false)
  assert.ok(hasMidEaccesWarn(warnings1), 'Host #1 must warn with mid path and EACCES')
  await ctx1.dispose()

  // Restart as Host #2 while mid is STILL 0o300 (cold start: directories already
  // exist, so mkdirSync creates nothing). mid must STILL warn with EACCES and
  // NEVER be silently dropped into syncedDirs as an OS boundary.
  const warnings2 = []
  const ctx2 = fakeContext()
  ctx2.logger = { warn: (...args) => warnings2.push(args), info() {} }
  const rt2 = { ctx: ctx2, home, state: { bots: {}, rooms: {} }, readOnly: () => undefined, warn: (...args) => warnings2.push(args) }
  installHandoffs(rt2)
  cleanup.dispose(async () => { await ctx2.dispose() })
  spy.clear()

  assert.equal(rt2.keepResultFile('w-eacces-2', body), 'w-eacces-2.txt')
  assert.equal(spy.events.some(e => e.op === 'fsyncSync' && e.path === mid), false)
  assert.ok(hasMidEaccesWarn(warnings2), 'restarted Host #2 must still warn with mid path and EACCES')

  // Restore read permission on mid and write again in Host #2: mid must still be
  // owed in pendingSyncDirs, retry, and fsync cleanly.
  chmodSync(mid, 0o755)
  spy.clear()
  assert.equal(rt2.keepResultFile('w-eacces-3', body), 'w-eacces-3.txt')
  assert.ok(
    spy.events.some(e => e.op === 'fsyncSync' && e.path === mid),
    'restoring permissions after restart must retry and fsync mid on the next write',
  )
  // Once proven, the following write does not repeat mid.
  spy.clear()
  assert.equal(rt2.keepResultFile('w-eacces-4', body), 'w-eacces-4.txt')
  assert.equal(spy.events.some(e => e.op === 'fsyncSync' && e.path === mid), false)
})

// R6 P2-1 regression: a trailing slash on rt.home must be normalized before
// walking ancestor chains so recreating handoff-results never walks past home
// into unrelated parent/system directories.
test('handoffs.js: trailing slash on rt.home normalizes before chain traversal', { skip: skipOnWindows }, async (t) => {
  const cleanup = createCleanup(t)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const outer = cleanup.dir('ds-bot-csd-slash-')
  const mid = join(outer, 'mid')
  const normalizedHome = resolve(join(mid, 'home'))
  const trailingHome = `${normalizedHome}/`
  const resultsDir = join(normalizedHome, 'handoff-results')
  const warnings = []
  const ctx = fakeContext()
  ctx.logger = { warn: (...args) => warnings.push(args), info() {} }
  const rt = { ctx, home: trailingHome, state: { bots: {}, rooms: {} }, readOnly: () => undefined, warn: (...args) => warnings.push(args) }
  installHandoffs(rt)
  cleanup.dispose(async () => { await ctx.dispose() })
  const body = `result-body-${'r'.repeat(TEXT_KEPT + 128)}`

  // Warm write proves the entire ancestor chain.
  assert.equal(rt.keepResultFile('w-slash-0', body), 'w-slash-0.txt')
  // Remove only handoff-results; home itself still exists.
  rmSync(resultsDir, { recursive: true, force: true })
  spy.clear()

  assert.equal(rt.keepResultFile('w-slash-1', body), 'w-slash-1.txt')
  const fsynced = spy.events.filter(e => e.op === 'fsyncSync').map(e => e.path)
  assert.ok(fsynced.includes(normalizedHome), 'normalized home must be re-flushed for recreated handoff-results')
  assert.ok(fsynced.includes(resultsDir), 'recreated handoff-results must be flushed')
  assert.equal(fsynced.includes(mid), false, 'trailing slash must not walk past home to mid')
  assert.equal(fsynced.includes(outer), false, 'trailing slash must not walk past home to outer')
})

// R6/R7 P2-2 regression: when POSIX syncDirSync returns false (filesystem reports
// EINVAL/ENOTSUP for directory fsync), both the ancestor-chain flush and the
// post-rename resultsDir flush must emit warnings instead of passing silently,
// and a non-home intermediate ancestor (with no fallback re-queue) must stay
// owed and flush together with resultsDir once directory fsync recovers.
test('handoffs.js: POSIX unsupported directory fsync (false) warns and keeps non-home ancestor owed', { skip: skipOnWindows }, async (t) => {
  const cleanup = createCleanup(t)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const outer = cleanup.dir('ds-bot-csd-einval-')
  const mid = join(outer, 'mid')
  const home = join(mid, 'home')
  const resultsDir = join(home, 'handoff-results')
  const warnings = []
  const ctx = fakeContext()
  ctx.logger = { warn: (...args) => warnings.push(args), info() {} }
  const rt = { ctx, home, state: { bots: {}, rooms: {} }, readOnly: () => undefined, warn: (...args) => warnings.push(args) }
  installHandoffs(rt)
  cleanup.dispose(async () => { await ctx.dispose() })
  const body = `result-body-${'r'.repeat(TEXT_KEPT + 128)}`

  const EINVAL = () => Object.assign(new Error('invalid argument'), { code: 'EINVAL' })
  let unsupported = true
  spy.setOnSyncOpen((path, flags) => {
    if (unsupported && flags === 'r' && (path === mid || path === resultsDir)) throw EINVAL()
  })

  assert.equal(rt.keepResultFile('w-einval-1', body), 'w-einval-1.txt')
  assert.equal(spy.events.some(e => e.op === 'fsyncSync' && e.path === mid), false)
  assert.equal(spy.events.some(e => e.op === 'fsyncSync' && e.path === resultsDir), false)
  assert.ok(
    warnings.some(args => args.map(String).join(' ').includes(mid) && args.map(String).join(' ').includes('unsupported')),
    'non-home ancestor chain returning false on POSIX must warn explicitly',
  )
  assert.ok(
    warnings.some(args => args.map(String).join(' ').includes('w-einval-1') && args.map(String).join(' ').includes('unsupported')),
    'post-rename resultsDir returning false on POSIX must warn explicitly',
  )

  // Once the filesystem supports directory fsync, BOTH the non-home ancestor
  // `mid` (which has no home-only fallback re-queue) and `resultsDir` flush.
  unsupported = false
  spy.setOnSyncOpen(null)
  spy.clear()
  assert.equal(rt.keepResultFile('w-einval-2', body), 'w-einval-2.txt')
  assert.ok(
    spy.events.some(e => e.op === 'fsyncSync' && e.path === mid),
    'non-home ancestor mid must remain owed after false return and flush once supported',
  )
  assert.ok(
    spy.events.some(e => e.op === 'fsyncSync' && e.path === resultsDir),
    'resultsDir must flush cleanly once supported',
  )
})

test('handoffs.js: a directory-fsync failure after the publish still counts the result as kept', { skip: skipOnWindows }, async (t) => {
  const cleanup = createCleanup(t)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const { rt, home, warnings } = handoffsRuntime(t, cleanup)
  const dir = join(home, 'handoff-results')
  mkdirSync(dir, { recursive: true })
  const body = `result-body-${'r'.repeat(TEXT_KEPT + 128)}`

  let injected = false
  spy.setOnSyncOpen((path, flags) => {
    if (!injected && path === dir && flags === 'r') {
      injected = true
      throw EIO()
    }
  })
  const name = rt.keepResultFile('w-flaky', body)
  spy.setOnSyncOpen(null)

  assert.equal(injected, true, 'the injected directory fsync failure must actually have fired')
  assert.equal(name, 'w-flaky.txt', 'the result is kept: the atomic publish already landed, the flush failure cannot un-publish it')
  assert.equal(readFileSync(join(dir, 'w-flaky.txt'), 'utf8'), body)
  assert.ok(
    warnings.some(args => args.map(String).join(' ').includes('w-flaky')),
    'a durability warning names the result instead of dropping it',
  )
})

test('handoffs.js: a pre-publish write failure cleans the temp file and returns undefined', async (t) => {
  const cleanup = createCleanup(t)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const { rt, home, warnings } = handoffsRuntime(t, cleanup)
  const body = `result-body-${'r'.repeat(TEXT_KEPT + 128)}`

  // The hook throws AFTER the real writeFileSync, so the temp file genuinely
  // exists on disk when the failure hits — the cleanup assertion below proves
  // the leftover is removed, not that it never existed.
  let injected = false
  spy.setOnWriteFileSync((path) => {
    if (!injected && path.endsWith('.tmp')) {
      injected = true
      throw EIO()
    }
  })
  const name = rt.keepResultFile('w-broken', body)
  spy.setOnWriteFileSync(null)

  assert.equal(injected, true, 'the injected write failure must actually have fired')
  assert.equal(name, undefined, 'a pre-publish failure never counts the result as kept')
  const dir = join(home, 'handoff-results')
  const leftovers = fs.readdirSync(dir).filter(entry => entry.includes('w-broken'))
  assert.deepEqual(leftovers, [], 'the temp file is cleaned up after a pre-publish failure')
  assert.equal(fs.existsSync(join(dir, 'w-broken.txt')), false)
  assert.ok(warnings.some(args => args.map(String).join(' ').includes('w-broken')), 'the failure is warned, not silent')
})

test('handoffs.js: a rename failure after the flushed write also cleans the temp file', async (t) => {
  const cleanup = createCleanup(t)
  const probe = cleanup.dir('ds-bot-csd-probe-')
  const spy = await spyFs(cleanup, probe)
  const { rt, home } = handoffsRuntime(t, cleanup)
  const body = `result-body-${'r'.repeat(TEXT_KEPT + 128)}`

  // The publish leg itself fails: the temp file is flushed and real on disk,
  // the rename never happens, and the same cleanup path must reap it.
  let injected = false
  spy.setOnRenameSync((src) => {
    if (!injected && src.endsWith('.tmp')) {
      injected = true
      throw EIO()
    }
  })
  const name = rt.keepResultFile('w-renfail', body)
  spy.setOnRenameSync(null)

  assert.equal(injected, true, 'the injected rename failure must actually have fired')
  assert.equal(name, undefined)
  const dir = join(home, 'handoff-results')
  assert.deepEqual(fs.readdirSync(dir).filter(entry => entry.includes('w-renfail')), [], 'the flushed temp file is cleaned even when the rename never ran')
})
