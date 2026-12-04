// The worker over a mock Orca host and a fake Discord socket.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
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
        workspaces: [{ id: 'w1', kind: 'worktree', name: 'fix-stuff', project: 'orca', path: 'C:/x', branch: 'main', hostId: 'local' }],
        truncated: false
      },
      'agents.list': { agents: [{ terminalId: 't', title: null, agent: 'claude', state: 'working', stateStartedAt: 0 }] },
      'agent.listSessions': {
        sessions: [
          session('a', true, Date.now() - 3 * DAY),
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
  assert.equal(set?.data.args.activity.details, 'Swimming in orca')
  assert.equal(set?.data.args.activity.state, '1 running · 2 sessions in 24h')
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
      // The global page is full and its oldest row is an hour old; w1 has 50 more of its own.
      'agent.listSessions': (params: { workspaceId?: string }) =>
        params?.workspaceId === 'w1' ? page('w', 50, false) : page('g', 200, true)
    }
  })
  const worker = await mountWorker(main, { host })
  await flush()
  const asked = host.callsOf('agent.listSessions') as { workspaceId?: string }[]
  assert.deepEqual(asked.map((p) => p.workspaceId ?? 'all'), ['all', 'w1'])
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
