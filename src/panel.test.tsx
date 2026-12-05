// The panel over a stand-in worker, and the worker's panel requests over a mock host.
import { assert, mockHost, mount, mountWorker, test } from 'orca/testing'
import type { PresenceState } from 'orca'
import * as panel from './panel'
import * as main from './worker'
import { transport } from './discordIpc'
import './protocol'

const base: PresenceState = {
  enabled: true,
  connected: true,
  discordUser: 'someone',
  lastError: null,
  hideAll: false,
  preview: { name: 'Orca - Swimming in orca', details: '1 running · 3 sessions in 24h', state: '12K tokens in 10 min · 3.4M lifetime', image: 'furnace_2', hover: 'Heat 2/5: glowing' },
  multipleHosts: true,
  servers: [],
  projects: [
    { name: 'orca', host: 'local', hostLabel: 'This computer', hidden: false, everywhere: false, learned: false, current: true, missing: false },
    { name: 'orca', host: 'ssh:devbox', hostLabel: 'devbox (SSH)', hidden: false, everywhere: false, learned: false, current: false, missing: false },
    { name: 'ClientCo', host: 'ssh:devbox', hostLabel: 'devbox (SSH)', hidden: true, everywhere: false, learned: false, current: false, missing: false }
  ]
}

test('toggles a project off Discord', async () => {
  const asked: unknown[] = []
  const host = mockHost({
    requests: {
      'presence.get': base,
      'presence.setHidden': (input) => {
        asked.push(input)
        return {
          ...base,
          projects: base.projects.map((p) => (p.name === input.name && p.host === input.host ? { ...p, hidden: input.hidden } : p))
        }
      }
    }
  })
  const view = await mount(panel, { host })
  assert.equal(view.valueOf({ testId: 'show:orca@ssh:devbox' }), true)
  assert.equal(view.valueOf({ testId: 'show:ClientCo@ssh:devbox' }), false)
  assert.ok(view.find({ type: 'KeyValue' })?.text.includes('Swimming in orca'), 'shows what Discord shows')
  await view.toggle({ testId: 'show:orca@ssh:devbox' })
  assert.deepEqual(asked, [{ name: 'orca', host: 'ssh:devbox', hidden: true }])
  assert.equal(view.valueOf({ testId: 'show:orca@ssh:devbox' }), false)
  assert.equal(view.valueOf({ testId: 'show:orca@local' }), true, 'the local copy stays shown')
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('hide every project disables the per-project switches', async () => {
  const host = mockHost({ requests: { 'presence.get': { ...base, hideAll: true } } })
  const view = await mount(panel, { host })
  assert.equal(view.valueOf({ label: 'Hide every project' }), true)
  assert.equal(view.find({ testId: 'show:orca@local' })?.disabled, true)
})

test('the worker hides per host and splits an every-host entry', async () => {
  transport.connect = () => {
    throw new Error('ENOENT')
  }
  const host = mockHost({
    settings: { clientId: '', hiddenRepos: 'orca, OldClient@ssh:gone' },
    results: {
      'workspace.readContext': null,
      'project.list': {
        projects: [
          { id: 'p1', name: 'orca', kind: 'git', hostId: 'local', path: 'C:/o' },
          { id: 'p2', name: 'orca', kind: 'git', hostId: 'ssh:devbox', path: '/o' },
          { id: 'p3', name: 'ClientCo', kind: 'git', hostId: 'runtime:studio', path: '/c' }
        ],
        truncated: false
      },
      'agent.listSessions': { sessions: [], truncated: false }
    }
  })
  const worker = await mountWorker(main, { host })
  let state = (await worker.request('presence.get')) as PresenceState
  assert.equal(state.multipleHosts, true)
  assert.deepEqual(
    state.projects.map((p) => [p.name, p.hostLabel, p.hidden, p.missing]),
    [
      ['ClientCo', 'studio (remote host)', false, false],
      ['OldClient', 'gone (SSH)', true, true],
      ['orca', 'This computer', true, false],
      ['orca', 'devbox (SSH)', true, false]
    ]
  )
  // Showing orca on this computer keeps it hidden on devbox.
  await worker.request('presence.setHidden', { name: 'orca', host: 'local', hidden: false })
  assert.equal(host.data().settings.hiddenRepos, 'OldClient@ssh:gone, orca@ssh:devbox')
  // Hiding a project on a remote host.
  state = (await worker.request('presence.setHidden', { name: 'ClientCo', host: 'runtime:studio', hidden: true })) as PresenceState
  assert.equal(host.data().settings.hiddenRepos, 'OldClient@ssh:gone, orca@ssh:devbox, ClientCo@runtime:studio')
  assert.equal(state.projects.find((p) => p.name === 'ClientCo')?.hidden, true)
  await worker.request('presence.setHidden', { name: 'OldClient', host: 'ssh:gone', hidden: false })
  await worker.request('presence.setHidden', { name: 'x, *', host: 'local', hidden: true })
  assert.ok(!host.data().settings.hiddenRepos?.toString().split(', ').includes('*'), 'a comma cannot smuggle in *')
  await worker.request('presence.setHidden', { name: 'x *', host: 'local', hidden: false })
  state = (await worker.request('presence.setHideAll', { hidden: true })) as PresenceState
  assert.equal(state.hideAll, true)
  assert.equal(host.data().settings.hiddenRepos, 'orca@ssh:devbox, ClientCo@runtime:studio, *')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('learns a remote host project from its workspace and names the host', async () => {
  transport.connect = () => {
    throw new Error('ENOENT')
  }
  const serverId = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d'
  const host = mockHost({
    settings: { clientId: '' },
    results: {
      'workspace.readContext': {
        workspaceId: `${serverId}::C:/Users/dev/orca/workspaces/acme-api/1234567-fix-login-redirect`,
        branch: 'ticket/1234567',
        displayName: '1234567-fix-login-redirect',
        terminals: []
      },
      'workspace.list': { workspaces: [], truncated: false },
      'project.list': { projects: [{ id: 'p1', name: 'orca', kind: 'git', hostId: 'local', path: 'C:/o' }], truncated: false },
      'agent.listSessions': { sessions: [], truncated: false }
    }
  })
  const worker = await mountWorker(main, { host })
  let state = (await worker.request('presence.get')) as PresenceState
  for (let i = 0; i < 100 && !(state.projects.some((p) => p.learned) && state.preview); i++) {
    await new Promise((resolve) => setTimeout(resolve, 20))
    state = (await worker.request('presence.get')) as PresenceState
  }
  const learned = state.projects.find((p) => p.learned)
  assert.equal(learned?.name, 'acme-api')
  assert.equal(learned?.host, `runtime:${serverId}`)
  assert.equal(learned?.hostLabel, 'Remote host 0a1b2c3d')
  assert.equal(learned?.current, true)
  assert.equal(state.preview?.name, 'Orca - Swimming in acme-api')
  state = (await worker.request('presence.nameServer', { host: `runtime:${serverId}`, name: 'Work PC' })) as PresenceState
  assert.equal(state.projects.find((p) => p.learned)?.hostLabel, 'Work PC (remote host)')
  await worker.request('presence.setHidden', { name: 'acme-api', host: `runtime:${serverId}`, hidden: true })
  assert.equal(host.data().settings.hiddenRepos, `acme-api@runtime:${serverId}`)
  state = (await worker.request('presence.get')) as PresenceState
  assert.equal(state.preview?.name, 'Orca - Swimming in the deep')
  state = (await worker.request('presence.forget', { name: 'acme-api', host: `runtime:${serverId}` })) as PresenceState
  assert.equal(state.projects.filter((p) => p.learned).length, 0)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})
