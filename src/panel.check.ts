// `orca plugin check` renders the panel once per scenario. `sharing` answers the panel directly
// (no Discord in a check): connected, one project hidden, one on a remote host.
import { defineCheck } from 'orca/testing'
import type { PresenceProject, PresenceState } from 'orca'

const project = (name: string, more: Partial<PresenceProject> = {}): PresenceProject => ({
  name,
  host: 'local',
  hostLabel: 'This computer',
  hidden: false,
  everywhere: false,
  learned: false,
  current: false,
  missing: false,
  ...more
})

const sharing: PresenceState = {
  enabled: true,
  connected: true,
  discordUser: 'robin',
  lastError: null,
  hideAll: false,
  servers: [{ host: 'ssh:devbox', label: 'devbox (SSH)', name: 'Devbox' }],
  multipleHosts: true,
  preview: {
    name: 'Orca - Swimming in storefront',
    details: '3 running · 14 sessions in 24h',
    state: '2.4M tokens in 10 min · 81M lifetime',
    image: 'furnace_4',
    hover: 'Heat 4/5: roaring'
  },
  projects: [
    project('storefront', { current: true }),
    project('api-server'),
    project('client-portal', { hidden: true, everywhere: true }),
    project('docs-site', { host: 'ssh:devbox', hostLabel: 'Devbox', learned: true })
  ]
}

export default defineCheck({
  setup: {},
  sharing: { requests: { 'presence.get': sharing } }
})
