// The plugin's worker. Orca keeps it running while the plugin is enabled (it owns a status bar
// item), so it can hold the Discord connection open and keep the presence current.
//
// - What you're in: the focused workspace (`workspace.changed`), its repo from `workspace.list`.
// - Agents: `agents.list` for that workspace, re-read on every `agent.status.changed`.
// - Discord: the local IPC socket (src/discordIpc.ts); reconnects while Discord is closed.
import type { OrcaWorkerApi } from 'orca/worker'
import type { PresenceProject, PresenceState } from 'orca'
import './protocol'
import { DiscordIpc, type Activity } from './discordIpc'
import { emptyMeter, fullBlastFor, heatLevel, notePeak, observe, readPeak, recentTokens, WINDOW_MS, type Peak } from './furnace'
import { forget, learn, parseRemoteWorkspace, readLearned, readServerNames, remoteHost, type LearnedProject } from './remote'
import { cleanName, hiddenEverywhere, hostLabel, isHidden, parseEntry, setHidden, setHideAll } from './hidden'
import { countSessions, missedRecent, type SessionPage } from './sessions'
import {
  buildActivity,
  NO_SESSIONS,
  readSettings,
  type AgentInfo,
  type SessionStats,
  type WorkspaceInfo
} from './presence'

/** Swappable in tests. */
export const clock = { now: (): number => Date.now() }

const ITEM = 'presence'
const PEAK_KEY = 'furnacePeak'
const LEARNED_KEY = 'learnedProjects'
const SERVER_NAMES_KEY = 'serverNames'
/** Discord allows about 5 activity updates per 20 s; stay under it. */
const MIN_SEND_GAP_MS = 4_000
const RECONNECT_MS = 15_000
/** Session counts are re-read at most this often (agent events can come in bursts). */
const SESSIONS_MAX_AGE_MS = 30_000
const DAY_MS = 24 * 60 * 60 * 1000
/** The most sessions Orca lists per call. */
const SESSION_LIMIT = 200

type Context = { workspaceId?: string; branch: string; displayName: string } | null

let stop: (() => void) | null = null

export function deactivate(): void {
  stop?.()
  stop = null
}

export default function activate(orca: OrcaWorkerApi): void {
  let context: Context = null
  let workspace: WorkspaceInfo | null = null
  let agents: AgentInfo = { working: 0, waiting: 0, total: 0 }
  /** When the current repo got focus; the Discord elapsed timer counts from here. */
  let startedAt: number | null = clock.now()
  let startedFor: string | null = null
  let lastSent: string | null = null
  let lastSentAt = 0
  let pending: ReturnType<typeof setTimeout> | null = null
  let connecting = false
  let lastError: string | null = null
  let current: Activity | null = null
  let sessions: SessionStats = NO_SESSIONS
  let sessionsAt = 0
  let meter = emptyMeter()
  let peak: Peak | null = null
  let peakLoaded = false
  /** The application id the open connection handshook with. */
  let connectedId = ''

  const ipc = new DiscordIpc(
    (message) => orca.log(message),
    () => {
      orca.log('Discord disconnected')
      lastSent = null
      void drawItem()
    }
  )

  const safely = (what: string, task: () => Promise<unknown>) => () =>
    void task().catch((error) => orca.log(`${what}: ${(error as Error).message}`))

  async function settings() {
    return (await orca.settings.get()) as Record<string, unknown>
  }

  async function enabled(): Promise<boolean> {
    const value = (await settings()).enabled
    return value !== false
  }

  async function clientId(): Promise<string> {
    const value = (await settings()).clientId
    return typeof value === 'string' ? value.trim() : ''
  }

  // --- Orca state -----------------------------------------------------------------------------

  async function resolveWorkspace(ctx: Context): Promise<WorkspaceInfo | null> {
    if (!ctx?.workspaceId) return null
    let repo = ''
    let host: string | null = null
    let known = true
    try {
      const { workspaces } = await orca.host.call('workspace.list')
      const row =
        workspaces.find((w) => w.id === ctx.workspaceId) ??
        workspaces.find((w) => w.id.endsWith(`:${ctx.workspaceId}`) || ctx.workspaceId!.endsWith(`:${w.id}`)) ??
        workspaces.find((w) => w.name === ctx.displayName && (w.branch ?? '') === ctx.branch)
      repo = row?.project?.trim() || ''
      host = row?.hostId ?? null
      if (!row) known = false
    } catch (error) {
      orca.log(`workspace.list: ${(error as Error).message}`)
      known = false
    }
    // A paired Orca server's workspace: Orca lists none of them, so read the project from the
    // workspace path and remember it for the panel.
    if (!known) {
      const remote = parseRemoteWorkspace(ctx.workspaceId)
      if (remote?.project) {
        const remoteHostId = remoteHost(remote.serverId)
        await rememberProject(remote.project, remoteHostId)
        return { repo: remote.project, host: remoteHostId, workspace: ctx.displayName, branch: ctx.branch }
      }
    }
    // Any other workspace Orca can't place has no project to check against the hidden list, so
    // nothing of it reaches Discord.
    if (!known || !repo) return { repo: '', host, workspace: ctx.displayName, branch: ctx.branch, unknown: true }
    return { repo, host, workspace: ctx.displayName, branch: ctx.branch }
  }

  async function learnedProjects(): Promise<LearnedProject[]> {
    return readLearned(await orca.storage.get(LEARNED_KEY))
  }

  async function serverNames(): Promise<Record<string, string>> {
    return readServerNames(await orca.storage.get(SERVER_NAMES_KEY))
  }

  async function saveLearned(list: LearnedProject[]): Promise<void> {
    await orca.storage.set(LEARNED_KEY, list as unknown as Parameters<typeof orca.storage.set>[1])
  }

  async function rememberProject(name: string, host: string): Promise<void> {
    const list = await learnedProjects()
    const known = list.find((p) => p.name.toLowerCase() === name.toLowerCase() && p.host === host)
    // lastSeen only needs to be roughly right; skip the write when it's fresh.
    if (known && clock.now() - known.lastSeen < 60 * 60_000) return
    await saveLearned(learn(list, name, host, clock.now()))
    orca.log(`Learned ${name} on ${host}`)
  }

  async function readAgents(): Promise<AgentInfo> {
    if (!context?.workspaceId) return { working: 0, waiting: 0, total: 0 }
    // Orca can't look up a paired server's workspace here (selector_not_found); don't ask.
    if (parseRemoteWorkspace(context.workspaceId)) return { working: 0, waiting: 0, total: 0 }
    try {
      const { agents: list } = await orca.host.call('agents.list', { workspaceId: context.workspaceId })
      return {
        working: list.filter((a) => a.state === 'working').length,
        waiting: list.filter((a) => a.state === 'waiting' || a.state === 'blocked').length,
        total: list.length
      }
    } catch {
      return { working: 0, waiting: 0, total: 0 }
    }
  }

  /** Running sessions and sessions active in the past 24 h, across every workspace. */
  async function readSessions(force = false): Promise<void> {
    if (!force && clock.now() - sessionsAt < SESSIONS_MAX_AGE_MS) return
    sessionsAt = clock.now()
    try {
      const since = clock.now() - DAY_MS
      const global = await orca.host.call('agent.listSessions', { limit: SESSION_LIMIT })
      const pages: SessionPage[] = [global]
      // One page holds the newest 200 only. When the day runs past it, ask each workspace that
      // was active in the window for its own 200 too; countSessions drops the overlap.
      if (missedRecent(global, since)) {
        const { workspaces } = await orca.host.call('workspace.list', { includeStatus: true })
        const active = workspaces.filter(
          (w) => !w.status || w.status.state === 'working' || (w.status.lastActivityAt ?? since) >= since
        )
        for (const w of active) {
          try {
            pages.push(await orca.host.call('agent.listSessions', { workspaceId: w.id, limit: SESSION_LIMIT }))
          } catch {
            // Gone since the list was read.
          }
        }
      }
      sessions = countSessions(pages, since)
      meter = observe(meter, pages.flatMap((page) => page.sessions), clock.now())
    } catch (error) {
      orca.log(`agent.listSessions: ${(error as Error).message}`)
    }
  }

  // --- Discord --------------------------------------------------------------------------------

  async function ensureConnected(): Promise<void> {
    if (ipc.connected || connecting) return
    if (!(await enabled())) return
    const id = await clientId()
    if (!id) {
      lastError = null
      await drawItem()
      return
    }
    connecting = true
    try {
      await ipc.connect(id)
      connectedId = id
      lastError = null
      lastSent = null
      const who = ipc.user?.global_name || ipc.user?.username
      orca.log(`Connected to Discord${who ? ` as ${who}` : ''}`)
      await push()
    } catch (error) {
      const message = (error as Error).message
      if (message !== lastError) orca.log(`Discord: ${message}`)
      lastError = message
    } finally {
      connecting = false
      await drawItem()
    }
  }

  /** Sends the current presence, at most once per MIN_SEND_GAP_MS and only when it changed. */
  async function push(): Promise<void> {
    if (!(await enabled())) {
      current = null
      if (ipc.connected) ipc.close()
      await drawItem()
      return
    }
    const presenceSettings = readSettings(await settings())
    const key = workspace ? workspace.repo : null
    if (key !== startedFor) {
      startedFor = key
      startedAt = clock.now()
    }
    const now = clock.now()
    const tokens = recentTokens(meter, now)
    const rate = tokens / (WINDOW_MS / 60_000)
    if (!peakLoaded) {
      peak = readPeak(await orca.storage.get(PEAK_KEY))
      peakLoaded = true
    }
    // The meter only has a full window once it has run that long; a partial one would understate.
    if (meter.since !== null && now - meter.since >= WINDOW_MS) {
      const next = notePeak(peak, rate, now)
      if (next !== peak) {
        peak = next
        await orca.storage.set(PEAK_KEY, next as unknown as Parameters<typeof orca.storage.set>[1])
      }
    }
    const furnace = { level: heatLevel(rate, fullBlastFor(presenceSettings.furnaceFullBlast, peak, now)), tokens }
    current = buildActivity(presenceSettings, workspace, agents, startedAt, sessions, furnace)
    await drawItem()
    if (!ipc.connected) return
    const json = JSON.stringify(current)
    if (json === lastSent) return
    const wait = lastSentAt + MIN_SEND_GAP_MS - clock.now()
    if (wait > 0) {
      if (!pending) {
        pending = setTimeout(() => {
          pending = null
          safely('push', push)()
        }, wait)
      }
      return
    }
    ipc.setActivity(current)
    lastSent = json
    lastSentAt = clock.now()
  }

  async function drawItem(): Promise<void> {
    const on = await enabled()
    const id = await clientId()
    let text = 'Discord'
    let tone: 'neutral' | 'success' | 'warning' = 'neutral'
    let tooltip: string
    if (!on) {
      text = 'Discord: off'
      tooltip = 'Discord Rich Presence is paused. Click to turn it on.'
    } else if (!id) {
      text = 'Discord: set up'
      tone = 'warning'
      tooltip =
        'Needs a Discord application ID: Settings → Plugins → Discord Rich Presence. See the README for how to make one.'
    } else if (!ipc.connected) {
      tooltip = `Not connected${lastError ? `: ${lastError}` : ''}. Retrying every ${RECONNECT_MS / 1000}s. Click to pause.`
    } else {
      tone = 'success'
      tooltip = [current?.details, current?.state, 'Click to pause'].filter(Boolean).join('\n')
    }
    await orca.host.call('statusBar.update', { id: ITEM, text, tone, tooltip, visible: true })
    await announce()
  }

  // --- Panel ----------------------------------------------------------------------------------

  let lastAnnounced = ''

  /** Orca's projects on every host, one per name and host. */
  async function listProjects(): Promise<{ name: string; host: string; learned?: boolean }[]> {
    try {
      const { projects } = await orca.host.call('project.list')
      const seen = new Set<string>()
      const out: { name: string; host: string; learned?: boolean }[] = []
      for (const p of projects) {
        const name = p.name.trim()
        const host = p.hostId ?? 'local'
        const key = `${name.toLowerCase()}@${host.toLowerCase()}`
        if (!name || seen.has(key)) continue
        seen.add(key)
        out.push({ name, host })
      }
      for (const p of await learnedProjects()) {
        const key = `${p.name.toLowerCase()}@${p.host.toLowerCase()}`
        if (seen.has(key)) continue
        seen.add(key)
        out.push({ name: p.name, host: p.host, learned: true })
      }
      return out
    } catch (error) {
      orca.log(`project.list: ${(error as Error).message}`)
      return (await learnedProjects()).map((p) => ({ name: p.name, host: p.host, learned: true }))
    }
  }

  async function panelState(): Promise<PresenceState> {
    const hidden = readSettings(await settings()).hiddenRepos
    const listed = await listProjects()
    const names = await serverNames()
    const rows: PresenceProject[] = listed.map(({ name, host, learned }) => ({
      name,
      host,
      hostLabel: hostLabel(host, names),
      learned: Boolean(learned),
      hidden: isHidden(name, host, hidden.filter((h) => h.trim() !== '*')),
      everywhere: hiddenEverywhere(name, hidden),
      current: false,
      missing: false
    }))
    // Hidden entries for projects Orca no longer has, so they can be shown again.
    for (const raw of hidden) {
      if (raw.trim() === '*') continue
      const entry = parseEntry(raw)
      const known = listed.some(
        (p) =>
          p.name.toLowerCase() === entry.name.toLowerCase() &&
          (entry.host === null || p.host.toLowerCase() === entry.host.toLowerCase())
      )
      if (!known) {
        rows.push({
          name: entry.name,
          host: entry.host,
          hostLabel: entry.host ? hostLabel(entry.host, names) : 'Every host',
          learned: false,
          hidden: true,
          everywhere: entry.host === null,
          current: false,
          missing: true
        })
      }
    }
    if (workspace) {
      const here = (workspace.host ?? 'local').toLowerCase()
      const row = rows.find((r) => r.name.toLowerCase() === workspace!.repo.toLowerCase() && (r.host ?? '').toLowerCase() === here)
      if (row) row.current = true
    }
    const hosts = new Set(rows.map((r) => r.host ?? ''))
    const on = await enabled()
    return {
      enabled: on,
      connected: ipc.connected,
      discordUser: ipc.user?.global_name || ipc.user?.username || null,
      lastError,
      hideAll: hidden.some((h) => h.trim() === '*'),
      servers: [...new Set(rows.map((r) => r.host).filter((h): h is string => !!h && h.toLowerCase().startsWith('runtime:')))].map(
        (host) => {
          const id = host.slice('runtime:'.length).toLowerCase()
          return { host, label: hostLabel(host, names), name: names[id] ?? '' }
        }
      ),
      multipleHosts: hosts.size > 1,
      preview:
        on && current
          ? {
              details: current.details ?? null,
              state: current.state ?? null,
              image: current.assets?.large_image ?? null,
              hover: current.assets?.large_text ?? null
            }
          : null,
      projects: rows.sort(
        (a, b) =>
          Number(b.current) - Number(a.current) ||
          a.name.localeCompare(b.name) ||
          Number(b.host === 'local') - Number(a.host === 'local') ||
          a.hostLabel.localeCompare(b.hostLabel)
      )
    }
  }

  /** Tells open panels what changed; skips repeats (posts are rate limited). */
  async function announce(): Promise<void> {
    const next = await panelState()
    const json = JSON.stringify(next)
    if (json === lastAnnounced) return
    lastAnnounced = json
    orca.panels.post('presence.changed', next)
  }

  async function hiddenList(): Promise<string[]> {
    return readSettings(await settings()).hiddenRepos
  }

  // Each change lands in the hiddenRepos setting, so the panel and Settings stay one list;
  // settings.onDidChange then pushes the new presence.
  orca.panels.handle('presence.get', () => panelState())
  orca.panels.handle('presence.setHidden', async ({ name, host, hidden }) => {
    name = cleanName(name)
    if (!name || name === '*') return panelState()
    const list = await hiddenList()
    let next: string[]
    if (host === null) {
      // A stale every-host entry: drop it, or put it back.
      next = list.filter((raw) => parseEntry(raw).host !== null || raw.trim().toLowerCase() !== name.trim().toLowerCase())
      if (hidden) next.push(name)
    } else {
      const hostsWithName = (await listProjects())
        .filter((p) => p.name.toLowerCase() === name.trim().toLowerCase())
        .map((p) => p.host)
      next = setHidden(list, name, host, hidden, hostsWithName)
    }
    await orca.settings.set('hiddenRepos', next.join(', '))
    await push()
    return panelState()
  })
  orca.panels.handle('presence.nameServer', async ({ host, name }) => {
    const id = host.replace(/^runtime:/i, '').toLowerCase()
    const next = { ...(await serverNames()) }
    const clean = cleanName(name).slice(0, 40)
    if (clean) next[id] = clean
    else delete next[id]
    await orca.storage.set(SERVER_NAMES_KEY, next)
    return panelState()
  })
  orca.panels.handle('presence.forget', async ({ name, host }) => {
    await saveLearned(forget(await learnedProjects(), name, host))
    return panelState()
  })
  orca.panels.handle('presence.setHideAll', async ({ hidden }) => {
    await orca.settings.set('hiddenRepos', setHideAll(await hiddenList(), hidden).join(', '))
    await push()
    return panelState()
  })
  orca.panels.handle('presence.setEnabled', async ({ enabled: next }) => {
    await orca.settings.set('enabled', next)
    if (!next) ipc.close()
    lastSent = null
    await ensureConnected()
    await push()
    return panelState()
  })

  // --- Events ---------------------------------------------------------------------------------

  orca.events.on('workspace.changed', async (payload) => {
    context = payload.context
    workspace = await resolveWorkspace(context)
    agents = await readAgents()
    await push()
  })

  orca.events.on('agent.status.changed', async (payload) => {
    await readSessions()
    if (payload.workspaceId && payload.workspaceId === context?.workspaceId) agents = await readAgents()
    await push()
  })

  orca.settings.onDidChange(
    safely('settings change', async () => {
      // Paused, or a new application id (which needs a new handshake): hang up first.
      if (!(await enabled()) || (ipc.connected && (await clientId()) !== connectedId)) ipc.close()
      lastSent = null
      await ensureConnected()
      await push()
    })
  )

  // --- Commands -------------------------------------------------------------------------------

  orca.commands.register('discordPresence.toggle', async () => {
    const next = !(await enabled())
    await orca.settings.set('enabled', next)
    if (!next) ipc.close()
    lastSent = null
    await ensureConnected()
    await push()
    return next ? 'Discord Rich Presence is on.' : 'Discord Rich Presence is paused.'
  })

  orca.commands.register('discordPresence.reconnect', async () => {
    ipc.close()
    await ensureConnected()
    return ipc.connected ? 'Connected to Discord.' : `Not connected: ${lastError ?? 'set the application ID first'}`
  })

  // --- Start ----------------------------------------------------------------------------------

  deactivate()
  const timer = setInterval(
    safely('tick', async () => {
      await ensureConnected()
      await readSessions()
      await push()
    }),
    RECONNECT_MS
  )
  ;(timer as unknown as { unref?: () => void }).unref?.()
  stop = () => {
    clearInterval(timer)
    if (pending) clearTimeout(pending)
    pending = null
    try {
      ipc.setActivity(null)
    } catch {
      // Going away anyway.
    }
    ipc.close()
  }
  void (async () => {
    const ctx = (await orca.host.call('workspace.readContext')) as Context
    if (context === null) {
      context = ctx
      workspace = await resolveWorkspace(context)
      agents = await readAgents()
    }
    await readSessions(true)
    await ensureConnected()
    await push()
  })().catch((error) => orca.log(`start: ${(error as Error).message}`))
}
