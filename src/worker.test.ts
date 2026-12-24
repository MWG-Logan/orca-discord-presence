// The worker over a mock Orca host and a fake Discord socket.
import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import { decodeFrames, encodeFrame, OP_FRAME, OP_HANDSHAKE, transport, type IpcSocket } from './discordIpc'
import * as main from './worker'

type Listener = (...args: any[]) => void

/** A Discord that answers the handshake on pipe 0 and records every frame after it. */
function fakeDiscord() {
  const sent: { op: number; data: any }[] = []
  transport.platform = () => 'win32'
  transport.pid = () => 42
  transport.connect = (path: string): IpcSocket => {
    const listeners: Record<string, Listener[]> = {}
    const emit = (event: string, ...args: unknown[]) => (listeners[event] ?? []).forEach((l) => l(...args))
    const socket: IpcSocket = {
      on(event: string, listener: Listener) {
        ;(listeners[event] ??= []).push(listener)
        return socket
      },
      write(data: Uint8Array) {
        for (const frame of decodeFrames(data).frames) {
          sent.push(frame)
          if (frame.op === OP_HANDSHAKE) {
            setTimeout(() => emit('data', encodeFrame(OP_FRAME, { evt: 'READY', data: { user: { username: 'someone' } } })))
          }
        }
        return true
      },
      destroy() {
        setTimeout(() => emit('close'))
        return socket
      }
    } as IpcSocket
    setTimeout(() => (path.endsWith('discord-ipc-0') ? emit('connect') : emit('error', new Error('ENOENT'))))
    return socket
  }
  return sent
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 50))

/** Waits until `check` holds (the worker's start-up is a chain of async host calls), up to 2 s. */
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 20))
}

const DAY = 24 * 60 * 60 * 1000
const session = (sessionId: string, running: boolean, updatedAt: number) => ({
  sessionId,
  agent: 'claude',
  title: 't',
  workspaceId: null,
  hostId: 'local',
  branch: null,
  createdAt: null,
  updatedAt,
  messageCount: 1,
  totalTokens: 1,
  running
})

const ctx = { workspaceId: 'w1', branch: 'main', displayName: 'fix-stuff', terminals: [] }

test('connects and swims in the focused repo', async () => {
  const sent = fakeDiscord()
  const host = mockHost({
    settings: { clientId: '1234567890' },
    results: {
      'workspace.readContext': ctx,
      'workspace.list': {
        workspaces: [
          { id: 'w1', kind: 'worktree', name: 'fix-stuff', project: 'orca', path: 'C:/x', branch: 'main', hostId: 'local', status: { state: 'working', unread: false, terminalCount: 2, lastActivityAt: Date.now() } },
          { id: 'w2', kind: 'worktree', name: 'idle', project: 'orca', path: 'C:/y', branch: 'idle', hostId: 'local', status: { state: 'active', unread: false, terminalCount: 1, lastActivityAt: Date.now() } }
        ],
        truncated: false
      },
      // w1: one agent working, one waiting on a person. w2 isn't working, so it's never asked.
      'agents.list': (params: { workspaceId?: string }) => ({
        agents:
          params?.workspaceId === 'w2'
            ? [{ terminalId: 'x', title: null, agent: 'claude', state: 'working', stateStartedAt: 0 }]
            : [
                { terminalId: 't', title: null, agent: 'claude', state: 'working', stateStartedAt: 0 },
                { terminalId: 'u', title: null, agent: 'codex', state: 'waiting', stateStartedAt: 0 }
              ]
      }),
      'agent.listSessions': {
        sessions: [
          // Three sessions have a terminal open; only one agent is actually working.
          session('a', true, Date.now() - 3 * DAY),
          session('d', true, Date.now() - 5000),
          session('e', true, Date.now() - 6000),
          session('b', false, Date.now() - 1000),
          session('c', false, Date.now() - 2 * DAY)
        ],
        truncated: false
      }
    }
  })
  const worker = await mountWorker(main, { host })
  await until(() => sent.some((f) => f.data?.cmd === 'SET_ACTIVITY'))
  assert.equal(sent[0]?.op, OP_HANDSHAKE)
  assert.equal(sent[0]?.data.client_id, '1234567890')
  const set = sent.find((f) => f.data?.cmd === 'SET_ACTIVITY')
  assert.equal(set?.data.args.pid, 42)
  assert.equal(set?.data.args.activity.name, 'Orca - Swimming in orca')
  assert.equal(set?.data.args.activity.details, '1 running · 4 sessions in 24h')
  const asked = (host.callsOf('agents.list') as { workspaceId?: string }[]).map((p) => p.workspaceId)
  assert.ok(!asked.includes('w2'), 'a workspace Orca does not flag as working is not asked')
  const item = host.callsOf('statusBar.update').at(-1) as { tone: string }
  assert.equal(item.tone, 'success')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('asks each active workspace when the newest 200 sessions do not cover the day', async () => {
  fakeDiscord()
  const now = Date.now()
  const page = (prefix: string, n: number, truncated: boolean) => ({
    sessions: Array.from({ length: n }, (_, i) => session(`${prefix}${i}`, i === 0, now - i * 60_000)),
    truncated
  })
  const host = mockHost({
    settings: { clientId: '1234567890' },
    results: {
      'workspace.readContext': null,
      'workspace.list': {
        workspaces: [
          { id: 'w1', kind: 'worktree', name: 'a', project: 'orca', path: 'C:/a', branch: 'main', hostId: 'local', status: { state: 'working', unread: false, terminalCount: 1, lastActivityAt: now } },
          { id: 'w2', kind: 'worktree', name: 'b', project: 'orca', path: 'C:/b', branch: 'b', hostId: 'local', status: { state: 'inactive', unread: false, terminalCount: 0, lastActivityAt: now - 3 * DAY } }
        ],
        truncated: false
      },
      'agents.list': {
        agents: [
          { terminalId: 't1', title: null, agent: 'claude', state: 'working', stateStartedAt: 0 },
          { terminalId: 't2', title: null, agent: 'claude', state: 'working', stateStartedAt: 0 }
        ]
      },
      // The global page is full and its oldest row is an hour old; w1 has 50 more of its own.
      'agent.listSessions': (params: { workspaceId?: string }) =>
        params?.workspaceId === 'w1' ? page('w', 50, false) : page('g', 200, true)
    }
  })
  const worker = await mountWorker(main, { host })
  await until(() => /250\+/.test((host.callsOf('statusBar.update').at(-1) as { tooltip?: string } | undefined)?.tooltip ?? ''))
  const asked = host.callsOf('agent.listSessions') as { workspaceId?: string }[]
  // The first lifetime count asks every workspace, not only those active today.
  assert.deepEqual(asked.map((p) => p.workspaceId ?? 'all').slice(0, 3), ['all', 'w1', 'w2'])
  const item = host.callsOf('statusBar.update').at(-1) as { tooltip: string }
  assert.match(item.tooltip, /2 running · 250\+ sessions in 24h/)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('asks for setup when the application id is cleared', async () => {
  fakeDiscord()
  const host = mockHost({ settings: { clientId: '' }, results: { 'workspace.readContext': null } })
  const worker = await mountWorker(main, { host })
  await flush()
  const item = host.callsOf('statusBar.update').at(-1) as { text: string; tone: string }
  assert.equal(item.text, 'Discord: set up')
  assert.equal(item.tone, 'warning')
  await worker.deactivate()
})

test('the furnace re-reads token totals every few seconds while agents work', async () => {
  const sent = fakeDiscord()
  let total = 1_000_000
  const host = mockHost({
    settings: { clientId: '1234567890' },
    results: {
      'workspace.readContext': null,
      'workspace.list': {
        workspaces: [
          { id: 'w1', kind: 'worktree', name: 'a', project: 'orca', path: 'C:/a', branch: 'main', hostId: 'local', status: { state: 'working', unread: false, terminalCount: 1, lastActivityAt: Date.now() } }
        ],
        truncated: false
      },
      'agents.list': { agents: [{ terminalId: 't', title: null, agent: 'claude', state: 'working', stateStartedAt: 0 }] },
      // Each read finds 50K more tokens in the working session.
      'agent.listSessions': () => {
        total += 50_000
        return { sessions: [{ ...session('s', true, Date.now()), totalTokens: total }], truncated: false }
      }
    }
  })
  const worker = await mountWorker(main, { host })
  const last = () => sent.filter((f) => f.data?.cmd === 'SET_ACTIVITY').at(-1)?.data.args.activity
  await until(() => last()?.assets?.large_text !== undefined)
  assert.equal(last().assets.large_text, 'Heat 1/5: embers', 'not cold while an agent works, even on the baseline read')
  assert.match(last().state, /^0 tokens in 10 min/)
  // No agent event and well before the 15 s tick: only the 5 s furnace poll can warm it.
  await new Promise((resolve) => setTimeout(resolve, 5_600))
  assert.match(last().state ?? '', /^\d+K tokens in 10 min/)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('a restart keeps the furnace warm instead of starting cold', async () => {
  const sent = fakeDiscord()
  const now = Date.now()
  const host = mockHost({
    settings: { clientId: '1234567890' },
    // What the previous run saved a moment ago: 120K tokens in its window.
    storage: { furnaceMeter: { meter: { totals: { s: 5_000_000 }, samples: [[now - 30_000, 120_000]], since: now - 600_000 }, savedAt: now - 5_000 } },
    results: {
      'workspace.readContext': null,
      'workspace.list': { workspaces: [], truncated: false },
      'agent.listSessions': { sessions: [{ ...session('s', false, now), totalTokens: 5_000_000 }], truncated: false }
    }
  })
  const worker = await mountWorker(main, { host })
  await until(() => sent.some((f) => f.data?.cmd === 'SET_ACTIVITY'))
  const activity = sent.filter((f) => f.data?.cmd === 'SET_ACTIVITY').at(-1)?.data.args.activity
  assert.match(activity.state, /^120K tokens in 10 min/)
  assert.notEqual(activity.assets.large_image, 'furnace_0')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

/** What a previous run saved: five billion tokens from sessions Orca no longer lists. */
const savedLifetime = (now: number) => ({ sessions: {}, retired: 5_000_000_000, retiredUntil: now - 30 * DAY, seenUntil: now - DAY, floor: false })
const statusChanged = { workspaceId: null, paneKey: 'p', state: 'working' as const, receivedAt: Date.now() }

test('an agent event during start-up does not count over the saved lifetime', async () => {
  const sent = fakeDiscord()
  const now = Date.now()
  const host = mockHost({
    settings: { clientId: '1234567890' },
    storage: { lifetimeTokens: savedLifetime(now) },
    results: {
      // Slow, so the event below is handled before start-up reaches the saved count.
      'workspace.readContext': () => new Promise((resolve) => setTimeout(() => resolve(null), 200)),
      'workspace.list': { workspaces: [], truncated: false },
      'agent.listSessions': { sessions: [{ ...session('s', false, now), totalTokens: 1_000_000 }], truncated: false }
    }
  })
  const worker = await mountWorker(main, { host })
  await worker.emit('agent.status.changed', statusChanged)
  await until(() => sent.some((f) => f.data?.cmd === 'SET_ACTIVITY'))
  const activity = sent.filter((f) => f.data?.cmd === 'SET_ACTIVITY').at(-1)?.data.args.activity
  assert.match(activity.state, / 5B lifetime$/)
  const saved = host.data().storage.lifetimeTokens as { retired: number; sessions: Record<string, unknown> }
  assert.equal(saved.retired, 5_000_000_000)
  assert.ok('s' in saved.sessions, 'the new session is added to the saved count')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('stopping before the saved lifetime has loaded leaves it alone', async () => {
  fakeDiscord()
  const now = Date.now()
  const stored = savedLifetime(now)
  const host = mockHost({
    settings: { clientId: '1234567890' },
    storage: { lifetimeTokens: stored },
    results: {
      'workspace.readContext': () => new Promise((resolve) => setTimeout(() => resolve(null), 200)),
      'workspace.list': { workspaces: [], truncated: false },
      'agent.listSessions': { sessions: [], truncated: false }
    }
  })
  const worker = await mountWorker(main, { host })
  await worker.deactivate()
  await flush()
  assert.deepEqual(host.data().storage.lifetimeTokens, stored)
})

test('a saved lifetime that fails to load is not replaced, and is read again', async () => {
  const sent = fakeDiscord()
  const now = Date.now()
  let failing = true
  const host = mockHost({
    settings: { clientId: '1234567890' },
    results: {
      'workspace.readContext': null,
      'workspace.list': { workspaces: [], truncated: false },
      'agent.listSessions': { sessions: [{ ...session('s', false, now), totalTokens: 1_000_000 }], truncated: false },
      'storage.get': (params: { key: string }) => {
        if (failing) throw hostError('unavailable', 'storage is not ready')
        return { value: params.key === 'lifetimeTokens' ? savedLifetime(now) : null }
      }
    }
  })
  const worker = await mountWorker(main, { host })
  await flush()
  // The handler fails too (it reads storage for the busiest rate); only the saves matter here.
  await worker.emit('agent.status.changed', statusChanged).catch(() => {})
  await flush()
  assert.equal(host.callsOf('storage.set').length, 0, 'nothing is saved while the saved count is out of reach')
  failing = false
  await worker.emit('agent.status.changed', statusChanged)
  await until(() => / 5B lifetime$/.test(sent.filter((f) => f.data?.cmd === 'SET_ACTIVITY').at(-1)?.data.args.activity.state ?? ''))
  assert.match(sent.filter((f) => f.data?.cmd === 'SET_ACTIVITY').at(-1)?.data.args.activity.state, / 5B lifetime$/)
  assert.equal((host.data().storage.lifetimeTokens as { retired: number }).retired, 5_000_000_000)
  await worker.deactivate()
})
