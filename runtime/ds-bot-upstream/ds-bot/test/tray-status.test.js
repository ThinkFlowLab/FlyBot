import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { bumpShapeRevision } from '../src/client/characters.js'
import { botAvatarSvg, botRecentOrderKey, selectTrayBots, trayIconKey, workSummaryKey } from '../src/client/tray-status.js'

describe('tray status selection', () => {
  test('ranks waiting > working > unread > idle and falls back to recent activity', () => {
    const roster = {
      mainBotId: 'main',
      bots: [
        { id: 'main', name: 'Main', role: 'Coordinator', sessionId: 's-main', color: 'deepseek', avatar: { shape: 'whale' } },
        { id: 'b-idle-old', name: 'Old', role: 'Archive', sessionId: 's-old' },
        { id: 'b-idle-new', name: 'New', role: 'Notes', sessionId: 's-new' },
        { id: 'b-unread', name: 'Helm', role: 'Design', sessionId: 's-unread' },
        { id: 'b-work', name: 'Lark', role: 'Ops', sessionId: 's-work' },
        { id: 'b-wait', name: 'Rate', role: 'QA', sessionId: 's-wait' },
        { id: 'b-hidden', name: 'Secret', sessionId: 's-hidden', hidden: true },
      ],
      inbox: { items: [{ id: 'in-1', botId: 'b-wait', group: 'decide', kind: 'approval' }] },
      botTails: {
        'b-idle-old': { lastAt: 1000 },
        'b-idle-new': { lastAt: 5000 },
        main: { lastAt: 3000 },
      },
    }
    const statuses = new Map([
      ['s-unread', { completionUnread: true }],
      ['s-work', { running: true }],
    ])
    const rows = selectTrayBots({ roster, statuses })
    assert.deepEqual(
      rows.map(row => [row.id, row.state]),
      [
        ['b-wait', 'waiting'],
        ['b-work', 'working'],
        ['b-unread', 'unread'],
        ['b-idle-new', 'idle'],
        ['main', 'idle'],
        ['b-idle-old', 'idle'],
      ],
    )
    assert.equal(rows.some(row => row.id === 'b-hidden'), false, 'hidden non-main Bots are excluded')
  })

  test('detects group-chat working state and completion unread map', () => {
    const roster = {
      mainBotId: 'main',
      bots: [
        { id: 'main', name: 'Main', sessionId: 's-main' },
        { id: 'b1', name: 'Worker', sessionId: 's-b1' },
        { id: 'b2', name: 'Replied', sessionId: 's-b2' },
      ],
    }
    const rows = selectTrayBots({
      roster,
      statuses: new Map(),
      completions: { 's-b2': true },
      work: { rooms: { r1: [{ botId: 'b1', tool: 'bash' }] } },
    })
    assert.deepEqual(
      rows.map(row => [row.id, row.state]),
      [
        ['b1', 'working'],
        ['b2', 'unread'],
        ['main', 'idle'],
      ],
    )
  })

  test('expands past default max up to maxActive when many Bots are active', () => {
    const bots = Array.from({ length: 10 }, (_, i) => ({
      id: `b${i}`,
      name: `Bot ${i}`,
      sessionId: `s${i}`,
    }))
    const statuses = new Map(bots.slice(0, 9).map(bot => [bot.sessionId, { running: true }]))
    const rows = selectTrayBots({ roster: { bots }, statuses, max: 6, maxActive: 8 })
    assert.equal(rows.length, 8)
  })

  test('tracks live task Sessions, read-only live work/approvals, and ignores stale static task.status snapshots', () => {
    const roster = {
      mainBotId: 'main',
      bots: [
        { id: 'main', name: 'Main', sessionId: 's-main' },
        {
          id: 'bg-stale',
          name: 'StaleSnapshot',
          sessionId: 's-fg-idle-0',
          tasks: [{ id: 't0', sessionId: 's-task-0', status: 'running', updatedAt: 4000 }],
        },
        {
          id: 'bg-runner',
          name: 'Scheduler',
          sessionId: 's-fg-idle',
          tasks: [{ id: 't1', sessionId: 's-task-run', segments: [{ sessionId: 's-task-run-p2' }] }],
        },
        {
          id: 'bg-done',
          name: 'Reporter',
          sessionId: 's-fg-idle-2',
          tasks: [{ id: 't2', sessionId: 's-task-done' }],
        },
        { id: 'ro-wait', name: 'ReadOnlyWait', sessionId: 's-fg-idle-5' },
        { id: 'work-bot', name: 'Worker', sessionId: 's-fg-idle-3' },
      ],
    }
    const statuses = new Map([
      ['s-fg-idle', { running: false }],
      ['s-task-0', { running: false }],
      ['s-task-run-p2', { running: true }],
      ['s-task-done', { completionUnread: true }],
    ])
    const rows = selectTrayBots({
      roster,
      statuses,
      work: {
        bots: { 'work-bot': { sessionId: 's-ro-task', taskId: 'ro-t1' } },
        approvals: [{ botId: 'ro-wait', answerable: false }],
      },
    })
    assert.deepEqual(
      rows.map(row => [row.id, row.state]),
      [
        ['ro-wait', 'waiting'],
        ['bg-runner', 'working'],
        ['work-bot', 'working'],
        ['bg-done', 'unread'],
        ['bg-stale', 'idle'],
        ['main', 'idle'],
      ],
    )
    assert.equal(
      workSummaryKey({ bots: { 'work-bot': { taskId: 'ro-t1' } }, approvals: [{ botId: 'ro-wait', answerable: false }] }),
      'work-bot|ro-wait',
    )
  })

  test('botRecentOrderKey stays stable while the top Bot streams and updates when another Bot overtakes it', () => {
    const roster = {
      mainBotId: 'main',
      bots: [
        { id: 'main', name: 'Main', sessionId: 's-main' },
        { id: 'b1', name: 'One', sessionId: 's-1', tasks: [{ id: 't1', sessionId: 's-1-task' }] },
      ],
    }
    const k1 = botRecentOrderKey(roster, { 's-main': { updatedAt: 2000 }, 's-1': { updatedAt: 1000 } })
    const k2 = botRecentOrderKey(roster, { 's-main': { updatedAt: 2500 }, 's-1': { updatedAt: 1000 } })
    const k3 = botRecentOrderKey(roster, { 's-main': { updatedAt: 2500 }, 's-1-task': { updatedAt: 3000 } })
    assert.equal(k1, k2, 'streaming updates on already-top Bot keep order key unchanged')
    assert.notEqual(k2, k3, 'newer activity on another Bot task updates order key')
    assert.equal(k3, 'b1,main')
  })
})

describe('tray avatar SVG and cache keys', () => {
  test('renders standalone SVG with concrete colors and no CSS variables', () => {
    const light = botAvatarSvg('whale', 'black', { dark: false })
    const dark = botAvatarSvg('whale', 'black', { dark: true })
    const grad = botAvatarSvg('star', 'aurora', { dark: false })
    const custom = botAvatarSvg('bear', '#12ab34', { dark: false })

    for (const svg of [light, dark, grad, custom]) {
      assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/)
      assert.doesNotMatch(svg, /var\(--/, 'standalone SVG must not use CSS variables')
    }
    assert.match(light, /fill="#000000"/)
    assert.match(dark, /fill="#FFFFFF"/)
    assert.match(grad, /linearGradient id="g"/)
    assert.match(custom, /fill="#12ab34"/)
  })

  test('shape revision invalidates character icon keys and photo keys use compact fingerprints', () => {
    const before = trayIconKey({ shape: 'whale', color: 'deepseek' }, { dark: false })
    bumpShapeRevision()
    const after = trayIconKey({ shape: 'whale', color: 'deepseek' }, { dark: false })
    assert.notEqual(before, after)

    const hugePhoto = `data:image/webp;base64,${'A'.repeat(20000)}`
    const photoKey = trayIconKey({ image: hugePhoto })
    assert.ok(photoKey.startsWith('img:'), 'photo key uses img prefix')
    assert.ok(photoKey.length < 64, 'photo key stays compact instead of duplicating the data URL')
  })
})
