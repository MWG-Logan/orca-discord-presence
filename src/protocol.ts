// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
export {}

declare module 'orca' {
  interface PresenceProject {
    name: string
    /** Orca's host id (`local`, `ssh:…`, `runtime:…`); null for a stale every-host entry. */
    host: string | null
    /** `This computer`, `devbox (SSH)`, `Every host`. */
    hostLabel: string
    /** Not shown on Discord: the name is swapped for "the deep" and the branch left out. */
    hidden: boolean
    /** Hidden by a plain entry covering every host the project is on. */
    everywhere: boolean
    /** A paired Orca server's project, remembered from visiting one of its workspaces. */
    learned: boolean
    /** The focused workspace is in this project. */
    current: boolean
    /** On the hidden list but no longer one of Orca's projects. */
    missing: boolean
  }

  interface PresenceState {
    enabled: boolean
    connected: boolean
    /** Discord's user, when connected. */
    discordUser: string | null
    lastError: string | null
    /** `*` is on the hidden list: no project name ever reaches Discord. */
    hideAll: boolean
    /** Paired Orca servers seen, with the name given each in the panel ('' for none). */
    servers: { host: string; label: string; name: string }[]
    /** Projects live on more than one host, so rows show where each one is. */
    multipleHosts: boolean
    /** What Discord shows now, or null while paused. */
    preview: { details: string | null; state: string | null; image: string | null; hover: string | null } | null
    projects: PresenceProject[]
  }

  interface PluginRequests {
    'presence.get': { output: PresenceState }
    /** Hides one project from Discord, or shows it again. */
    'presence.setHidden': { input: { name: string; host: string | null; hidden: boolean }; output: PresenceState }
    /** Names a paired Orca server in the panel; '' clears it. */
    'presence.nameServer': { input: { host: string; name: string }; output: PresenceState }
    /** Drops a remembered server project from the panel (it comes back if you visit it again). */
    'presence.forget': { input: { name: string; host: string }; output: PresenceState }
    'presence.setHideAll': { input: { hidden: boolean }; output: PresenceState }
    'presence.setEnabled': { input: { enabled: boolean }; output: PresenceState }
  }

  interface PluginPanelEvents {
    /** Posted when anything the panel shows changes. */
    'presence.changed': PresenceState
  }
}
