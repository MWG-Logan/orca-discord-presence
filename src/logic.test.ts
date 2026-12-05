// Pure logic: templates, privacy, Discord frames.
import { assert, test } from 'orca/testing'
import { decodeFrames, encodeFrame, OP_FRAME } from './discordIpc'
import { AUTO_FLOOR, describeFurnace, emptyMeter, readMeter, resumeMeter, formatTokens, fullBlastFor, furnaceLevel, notePeak, heatLevel, observe, recentTokens, WINDOW_MS } from './furnace'
import { countSessions } from './sessions'
import { emptyLifetime, lifetimeTotal, MAX_TRACKED, observeLifetime, readLifetime, RETIRE_AFTER_MS } from './lifetime'
import { learn, parseRemoteWorkspace } from './remote'
import { hostLabel, isHidden, parseEntry, setHidden } from './hidden'
import { buildActivity, DEFAULTS, describeAgents, fill, fitText, readSettings } from './presence'

const ws = { repo: 'orca', workspace: 'fix-the-thing', branch: 'feature/thing' }
const none = { working: 0, waiting: 0, total: 0 }

test('swims in the repo by default', () => {
  const activity = buildActivity(DEFAULTS, ws, { working: 2, waiting: 0, total: 3 }, 1000, {
    running: 7,
    last24h: 27583,
    truncated: false
  })
  assert.equal(activity.name, 'Orca - Swimming in orca')
  assert.equal(activity.details, '7 running · 27,583 sessions in 24h')
  assert.equal(activity.state, '0 tokens in 10 min · 0 lifetime')
  assert.deepEqual(activity.timestamps, { start: 1000 })
  assert.deepEqual(activity.assets, { large_image: 'furnace_0', large_text: 'Heat 0/5: cold' })
  const hot = buildActivity(DEFAULTS, ws, none, null, undefined, { level: 4, tokens: 1_234_567, lifetime: 2.4e9, lifetimeFloor: true })
  assert.deepEqual(hot.assets, { large_image: 'furnace_4', large_text: 'Heat 4/5: roaring' })
  assert.equal(hot.state, '1.2M tokens in 10 min · 2.4B+ lifetime')
  assert.equal(buildActivity({ ...DEFAULTS, nameTemplate: '' }, ws, none, null).name, undefined, 'empty leaves the app name')
  assert.equal(activity.status_display_type, 0)
  assert.equal(activity.type, 0)
  assert.equal(buildActivity({ ...DEFAULTS, activityType: 'watching', statusDisplay: 'details' }, ws, none, null).type, 3)
})

test('describes agents', () => {
  assert.equal(describeAgents({ working: 1, waiting: 2, total: 3 }), '1 agent working')
  assert.equal(describeAgents({ working: 0, waiting: 1, total: 1 }), '1 agent waiting')
  assert.equal(describeAgents({ working: 0, waiting: 0, total: 2 }), 'Agents idle')
  assert.equal(describeAgents(none), '')
})

test('leaves out an empty second line and trims dangling separators', () => {
  const activity = buildActivity({ ...DEFAULTS, stateTemplate: '{branch} · {agents}' }, ws, none, null)
  assert.equal(activity.state, 'feature/thing')
  assert.equal(buildActivity({ ...DEFAULTS, stateTemplate: '{agents}' }, ws, none, null).state, undefined)
  assert.equal(
    buildActivity(DEFAULTS, ws, none, null, { running: 0, last24h: 1000, truncated: true }).details,
    '0 running · 1,000+ sessions in 24h'
  )
  assert.equal(buildActivity(DEFAULTS, ws, none, null).timestamps, undefined)
})

test('hides listed repos, branch included', () => {
  const settings = { ...DEFAULTS, hiddenRepos: ['ORCA'], stateTemplate: 'on {branch}' }
  const activity = buildActivity(settings, ws, none, null)
  assert.equal(activity.name, 'Orca - Swimming in the deep')
  assert.equal(activity.state, 'on')
  assert.equal(buildActivity({ ...DEFAULTS, hiddenRepos: ['*'] }, ws, none, null).name, 'Orca - Swimming in the deep')
})

test('idles with no workspace', () => {
  const idle = buildActivity(DEFAULTS, null, none, null, { running: 1, last24h: 3, truncated: false })
  assert.equal(idle.name, 'Orca - Floating around')
  assert.equal(idle.details, '1 running · 3 sessions in 24h')
})

test('fits Discord text limits', () => {
  assert.equal(fitText('x'), undefined)
  assert.equal(fitText('a'.repeat(200))!.length, 128)
  assert.equal(fill('{repo} {nope}', { repo: 'r' }), 'r {nope}')
})

test('reads settings defensively', () => {
  const s = readSettings({ hiddenRepos: ' a, ,b ', statusDisplay: 'bogus', activityType: 'Streaming', showElapsed: false, detailsTemplate: 7 })
  assert.deepEqual(s.hiddenRepos, ['a', 'b'])
  assert.equal(s.statusDisplay, 'app')
  assert.equal(s.activityType, 'playing', 'streaming is not settable by apps')
  assert.equal(readSettings({ activityType: ' Competing ' }).activityType, 'competing')
  assert.equal(s.showElapsed, false)
  assert.equal(s.detailsTemplate, DEFAULTS.detailsTemplate)
  assert.equal(s.nameTemplate, 'Orca - Swimming in {repo}')
})

test('round-trips Discord frames, split across reads', () => {
  const a = encodeFrame(OP_FRAME, { evt: 'READY', n: 'é' })
  const b = encodeFrame(3, { x: 1 })
  const both = new Uint8Array(a.length + b.length)
  both.set(a)
  both.set(b, a.length)
  const first = decodeFrames(both.subarray(0, a.length + 3))
  assert.equal(first.frames.length, 1)
  assert.deepEqual(first.frames[0], { op: OP_FRAME, data: { evt: 'READY', n: 'é' } })
  assert.equal(first.rest.length, 3)
  const rest = new Uint8Array(first.rest.length + b.length - 3)
  rest.set(first.rest)
  rest.set(both.subarray(a.length + 3), first.rest.length)
  assert.deepEqual(decodeFrames(rest).frames, [{ op: 3, data: { x: 1 } }])
})

test('counts sessions once across overlapping pages', () => {
  const row = (sessionId: string, updatedAt: number, running = false) => ({
    sessionId,
    updatedAt,
    running,
    createdAt: null,
    totalTokens: 0
  })
  const since = 1000
  const stats = countSessions(
    [
      { sessions: [row('a', 5000, true), row('b', 4000), row('c', 2000)], truncated: true },
      { sessions: [row('b', 4000), row('d', 1500), row('e', 10, true), row('f', 10)], truncated: false }
    ],
    since
  )
  // a, b, c, d inside the day; e is running though stale; f is out.
  assert.deepEqual(stats, { last24h: 5, truncated: true })
  assert.equal(countSessions([{ sessions: [row('a', 10)], truncated: true }], since).truncated, false, 'cut off before the day')
})

test('meters tokens shoveled in, ignoring lifetime totals at start-up', () => {
  const r = (sessionId: string, totalTokens: number, createdAt: number) => ({ sessionId, totalTokens, createdAt, updatedAt: createdAt })
  let m = observe(emptyMeter(), [r('old', 5_000_000, 0)], 1000)
  assert.equal(recentTokens(m, 1000), 0, 'the first read is only a baseline')
  m = observe(m, [r('old', 5_100_000, 0), r('new', 40_000, 2000), r('stale', 9_000, 500)], 3000)
  // 100K more on old, all 40K of a session started after the baseline, nothing from one before it.
  assert.equal(recentTokens(m, 3000), 140_000)
  m = observe(m, [r('old', 5_100_000, 0)], 3000 + WINDOW_MS)
  assert.equal(recentTokens(m, 3000 + WINDOW_MS), 0, 'samples age out of the window')
})

test('heats up on a log scale', () => {
  assert.equal(heatLevel(0, 500_000), 0)
  assert.equal(heatLevel(10, 500_000), 1)
  assert.equal(heatLevel(5_000, 500_000), 2)
  assert.equal(heatLevel(30_000, 500_000), 3)
  assert.equal(heatLevel(200_000, 500_000), 4)
  assert.equal(heatLevel(500_000, 500_000), 5)
  assert.equal(heatLevel(9e9, 500_000), 5)
  assert.equal(formatTokens(950), '950')
  assert.equal(formatTokens(12_345), '12.3K')
  assert.equal(formatTokens(250_000_000), '250M')
})

test('scales to your own peak unless a fixed full blast is set', () => {
  const week = 7 * 24 * 60 * 60 * 1000
  assert.equal(fullBlastFor(300_000, null, 0), 300_000)
  assert.equal(fullBlastFor(0, null, 0), AUTO_FLOOR)
  const peak = notePeak(null, 4_000_000, 0)
  assert.equal(fullBlastFor(0, peak, 0), 3_000_000)
  assert.equal(fullBlastFor(0, peak, week), 1_500_000, 'halves after a week')
  assert.equal(notePeak(peak, 1_000_000, 0), peak, 'a lower rate keeps the peak')
  assert.equal(notePeak(peak, 2_500_000, week)?.rate, 2_500_000, 'beats the faded peak')
})

test('hides per host or everywhere', () => {
  const list = ['orca@ssh:devbox', 'ClientCo']
  assert.equal(isHidden('orca', 'ssh:devbox', list), true)
  assert.equal(isHidden('ORCA', 'local', list), false)
  assert.equal(isHidden('clientco', 'runtime:studio', list), true)
  assert.equal(isHidden('orca', null, ['orca@local']), true, 'no host recorded is this computer')
  assert.deepEqual(parseEntry('me@example.com'), { name: 'me@example.com', host: null }, 'an @ that is not a host stays in the name')
  assert.deepEqual(setHidden(['ClientCo'], 'ClientCo', 'ssh:a', false, ['local', 'ssh:a', 'ssh:b']), ['ClientCo@local', 'ClientCo@ssh:b'])
  assert.deepEqual(setHidden([], 'x', 'ssh:a', true, ['ssh:a']), ['x@ssh:a'])
  assert.equal(hostLabel('ssh:devbox'), 'devbox (SSH)')
  assert.equal(buildActivity(DEFAULTS, { ...ws, host: 'ssh:devbox' }, none, null).name, 'Orca - Swimming in orca')
  assert.equal(
    buildActivity({ ...DEFAULTS, hiddenRepos: ['orca@ssh:devbox'] }, { ...ws, host: 'ssh:devbox' }, none, null).name,
    'Orca - Swimming in the deep'
  )
})

test('a workspace whose project is unknown never leaks its name', () => {
  const activity = buildActivity(
    { ...DEFAULTS, stateTemplate: '{workspace} on {branch}' },
    { repo: '', workspace: '1234567-fix-login-redirect', branch: 'ticket/1234567', unknown: true },
    none,
    null
  )
  assert.equal(activity.name, 'Orca - Swimming in the deep')
  assert.equal(activity.state, 'the deep on')
})

test('reads a remote host workspace id', () => {
  const id = '0A1B2C3D-4e5f-4a6b-8c7d-9e0f1a2b3c4d'
  assert.deepEqual(parseRemoteWorkspace(`${id}::C:/Users/x/orca/workspaces/acme-api/1234567-thing`), {
    serverId: id.toLowerCase(),
    path: 'C:/Users/x/orca/workspaces/acme-api/1234567-thing',
    project: 'acme-api'
  })
  assert.equal(parseRemoteWorkspace(`${id}::/home/x/some-folder`)?.project, null, 'outside the worktree layout stays unknown')
  assert.equal(parseRemoteWorkspace('identity:wt2:local:b82c8125-a026-4470-904b-cc8c62317c1b'), null)
  const list = learn(learn([], 'A', 'runtime:x', 1), 'b', 'runtime:x', 2)
  assert.deepEqual(learn(list, 'a', 'runtime:x', 3).map((p) => [p.name, p.lastSeen]), [['a', 3], ['b', 2]])
})

test('rejects frames with a nonsense length instead of looping or buffering forever', () => {
  for (const length of [-8, 2 ** 30]) {
    const bad = new Uint8Array(8)
    new DataView(bad.buffer).setInt32(0, OP_FRAME, true)
    new DataView(bad.buffer).setInt32(4, length, true)
    assert.throws(() => decodeFrames(bad), /Bad frame length/)
  }
})

test('the furnace is only cold when nothing is happening', () => {
  assert.equal(furnaceLevel(0, 500_000, 0), 0)
  assert.equal(furnaceLevel(0, 500_000, 2), 1, 'an agent working shows embers before tokens land')
  assert.equal(furnaceLevel(500_000, 500_000, 1), 5)
  assert.equal(describeFurnace(0), 'Heat 0/5: cold')
  assert.equal(describeFurnace(1), 'Heat 1/5: embers')
  assert.equal(describeFurnace(5), 'Heat 5/5: full blast')
  assert.equal(describeFurnace(9), 'Heat 5/5: full blast')
})

test('the furnace keeps its window across a quick restart', () => {
  const meter = { totals: { s: 100 }, samples: [[1000, 50]] as [number, number][], since: 0 }
  const stored = readMeter(JSON.parse(JSON.stringify({ meter, savedAt: 1000 })))
  assert.deepEqual(resumeMeter(stored, 1000 + 60_000), meter, 'a minute later: picks up where it left off')
  assert.deepEqual(resumeMeter(stored, 1000 + WINDOW_MS + 1), emptyMeter(), 'past the window: a fresh baseline')
  assert.deepEqual(resumeMeter(stored, 500), emptyMeter(), 'a save from the future is ignored')
  assert.equal(readMeter({ meter: { samples: 'x' }, savedAt: 1 })?.meter.samples.length, 0)
  assert.equal(readMeter('junk'), null)
})

test('counts lifetime tokens across reads, restarts and retirement', () => {
  const row = (id: string, totalTokens: number, updatedAt: number) => ({ sessionId: id, totalTokens, updatedAt })
  const now = 10 * RETIRE_AFTER_MS
  // First read: everything reachable counts; a cut-off page makes it a floor.
  let life = observeLifetime(emptyLifetime(), [{ sessions: [row('a', 100, now), row('b', 50, now - 1000)], truncated: true }], now)
  assert.equal(lifetimeTotal(life), 150)
  assert.equal(life.floor, true)
  // Growth counts once, however many pages repeat a session; totals never go down.
  life = observeLifetime(life, [{ sessions: [row('a', 130, now + 1)], truncated: false }, { sessions: [row('a', 120, now + 1), row('c', 5, now + 2)], truncated: false }], now + 2)
  assert.equal(lifetimeTotal(life), 185)
  // Survives a save and reload, and catches up on growth that happened while it was off.
  life = readLifetime(JSON.parse(JSON.stringify(life)))
  life = observeLifetime(life, [{ sessions: [row('a', 200, now + 5000)], truncated: false }], now + 5000)
  assert.equal(lifetimeTotal(life), 255)
  // A quiet session is retired: still counted, not tracked, and not counted again if listed.
  const later = now + RETIRE_AFTER_MS + 1000
  life = observeLifetime(life, [], later)
  assert.equal(Object.keys(life.sessions).length, 1, 'only a, the newest, is still tracked')
  assert.equal(lifetimeTotal(life), 255)
  life = observeLifetime(life, [{ sessions: [row('b', 50, now - 1000)], truncated: false }], later)
  assert.equal(lifetimeTotal(life), 255)
  // Never more than MAX_TRACKED entries.
  const many = Array.from({ length: MAX_TRACKED + 5 }, (_, i) => row(`m${i}`, 1, later - i))
  life = observeLifetime(life, [{ sessions: many, truncated: false }], later)
  assert.ok(Object.keys(life.sessions).length <= MAX_TRACKED)
  assert.equal(lifetimeTotal(life), 255 + MAX_TRACKED + 5)
  assert.deepEqual(readLifetime('junk'), emptyLifetime())
})
