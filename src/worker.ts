// The plugin's worker. Orca keeps it running while the plugin is enabled (it owns a status bar
// item), so it can hold the Discord connection open and keep the presence current.
//
// - What you're in: the focused workspace (`workspace.changed`), its repo from `workspace.list`,
//   or for a remote host's workspace, from its path (src/remote.ts).
// - Running: agents working now across every workspace (`workspace.list` + `agents.list`),
//   re-read on every `agent.status.changed` and every 15 s.
// - 24 h count and furnace: Orca's Agent Session History (src/sessions.ts, src/furnace.ts);
//   token totals every 5 s while agents work, the rest every 30 s.
// - Panel: the Discord sidebar panel (src/panel.tsx) asks for state and edits the hidden list.
// - Discord: the local IPC socket (src/discordIpc.ts); reconnects while Discord is closed.
import type { OrcaWorkerApi } from 'orca/worker'
import type { PresenceProject, PresenceState } from 'orca'
import './protocol'
import { DiscordIpc, type Activity } from './discordIpc'
import { fullBlastFor, furnaceLevel, readMeter, resumeMeter, notePeak, observe, readPeak, recentTokens, WINDOW_MS, type Peak } from './furnace'
import { forget, learn, parseRemoteWorkspace, readLearned, readServerNames, remoteHost, type LearnedProject } from './remote'
import { cleanName, hiddenEverywhere, hostLabel, isHidden, parseEntry, setHidden, setHideAll } from './hidden'
import { countSessions, missedRecent, type SessionPage } from './sessions'
import { lifetimeTotal, observeLifetime, readLifetime, type Lifetime } from './lifetime'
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
const METER_KEY = 'furnaceMeter'
const LIFETIME_KEY = 'lifetimeTokens'
/** How often the furnace's rolling window and the lifetime count are saved. */
const METER_SAVE_MS = 30_000
/** How long the project list is reused; it only feeds the panel. */
const PROJECTS_MAX_AGE_MS = 60_000
const LEARNED_KEY = 'learnedProjects'
const SERVER_NAMES_KEY = 'serverNames'
/** Discord allows about 5 activity updates per 20 s; stay under it. */
const MIN_SEND_GAP_MS = 4_000
const RECONNECT_MS = 15_000
/** How often the furnace re-reads token totals while agents work or it's still warm. */
const FURNACE_MS = 5_000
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
  /** 24 h count; {running} comes from workingNow. */
  let sessions: Omit<SessionStats, 'running'> = NO_SESSIONS
  let sessionsAt = 0
  let meter = resumeMeter(null, 0)
  let meterSavedAt = 0
  let lifetime: Lifetime = readLifetime(null)
  let lifetimeSaved = ''
  /** Set once the saved meter and lifetime count are in memory; nothing is counted or saved before. */
  let storedLoaded = false
  let storedLoad: Promise<void> | null = null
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
    // A remote host's workspace: Orca lists none of them, so read the project from the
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
    // Orca can't look up a remote host's workspace here (selector_not_found); don't ask.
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

  /**
   * Agents working right now (status `working`, not just a terminal left open), across every
   * workspace Orca lists. Only workspaces Orca flags as working are asked for their agents.
   * Runs one at a time; a request while one is in flight re-runs once it lands.
   */
  let workingNow = 0
  let workingRun: Promise<void> | null = null
  let workingAgain = false
  async function readWorking(): Promise<void> {
    if (workingRun) {
      workingAgain = true
      return workingRun
    }
    workingRun = (async () => {
      do {
        workingAgain = false
        try {
          const { workspaces, statusTruncated } = await orca.host.call('workspace.list', { includeStatus: true })
          const busy = workspaces.filter((w) => w.status?.state === 'working' || (!w.status && statusTruncated))
          let count = 0
          for (const w of busy) {
            try {
              const { agents: list } = await orca.host.call('agents.list', { workspaceId: w.id })
              count += list.filter((a) => a.state === 'working').length
            } catch {
              // Gone since the list was read.
            }
          }
          workingNow = count
        } catch (error) {
          orca.log(`working agents: ${(error as Error).message}`)
        }
      } while (workingAgain)
    })().finally(() => {
      workingRun = null
    })
    return workingRun
  }

  /**
   * The furnace's fast path: only the newest sessions' token totals (where the work is), no
   * per-workspace fan-out and no counts. readSessions does the full read every 30 s.
   */
  let tokensRun: Promise<void> | null = null
  async function readTokens(): Promise<void> {
    if (tokensRun) return tokensRun
    tokensRun = (async () => {
      try {
        await loadStored()
        const page = await orca.host.call('agent.listSessions', { limit: SESSION_LIMIT })
        meter = observe(meter, page.sessions, clock.now())
        lifetime = observeLifetime(lifetime, [page], clock.now())
        await saveMeter()
      } catch (error) {
        orca.log(`furnace: ${(error as Error).message}`)
      }
    })().finally(() => {
      tokensRun = null
    })
    return tokensRun
  }

  /**
   * Loads the saved meter and lifetime count, once. Every read waits for it and nothing is saved
   * until it succeeds: a read or a save that ran first would write a fresh count over the saved
   * one. A failed load is tried again by the next read.
   */
  function loadStored(): Promise<void> {
    storedLoad ??= (async () => {
      const storedMeter = await orca.storage.get(METER_KEY)
      const storedLifetime = await orca.storage.get(LIFETIME_KEY)
      meter = resumeMeter(readMeter(storedMeter), clock.now())
      lifetime = readLifetime(storedLifetime)
      lifetimeSaved = JSON.stringify(lifetime)
      storedLoaded = true
    })().catch((error) => {
      storedLoad = null
      throw error
    })
    return storedLoad
  }

  /** Saves the rolling window and lifetime count at most every METER_SAVE_MS (or now, with `force`). */
  async function saveMeter(force = false): Promise<void> {
    if (!storedLoaded) return
    const now = clock.now()
    if (!force && now - meterSavedAt < METER_SAVE_MS) return
    meterSavedAt = now
    try {
      await orca.storage.set(METER_KEY, { meter, savedAt: now } as unknown as Parameters<typeof orca.storage.set>[1])
      const json = JSON.stringify(lifetime)
      if (json !== lifetimeSaved) {
        await orca.storage.set(LIFETIME_KEY, lifetime as unknown as Parameters<typeof orca.storage.set>[1])
        lifetimeSaved = json
      }
    } catch (error) {
      orca.log(`furnace save: ${(error as Error).message}`)
    }
  }

  /** Sessions active in the past 24 h, across every workspace, the token meter and lifetime count. */

  async function readSessions(force = false): Promise<void> {
    if (!force && clock.now() - sessionsAt < SESSIONS_MAX_AGE_MS) return
    sessionsAt = clock.now()
    try {
      await loadStored()
      const since = clock.now() - DAY_MS
      const global = await orca.host.call('agent.listSessions', { limit: SESSION_LIMIT })
      const pages: SessionPage[] = [global]
      // One page holds the newest 200 only. When the day runs past it, ask each workspace that
      // was active in the window for its own 200 too; countSessions drops the overlap. The first
      // lifetime count asks every workspace, to reach as far back as Orca allows.
      const seeding = lifetime.seenUntil === null && global.truncated
      if (seeding || missedRecent(global, since)) {
        const { workspaces } = await orca.host.call('workspace.list', { includeStatus: true })
        const active = workspaces.filter(
          (w) => seeding || !w.status || w.status.state === 'working' || (w.status.lastActivityAt ?? since) >= since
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
      lifetime = observeLifetime(lifetime, pages, clock.now())
      await saveMeter()
    } catch (error) {
      // The saved count didn't load: try again on the next read, not in 30 s.
      if (!storedLoaded) sessionsAt = 0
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
    const furnace = {
      level: furnaceLevel(rate, fullBlastFor(presenceSettings.furnaceFullBlast, peak, now), workingNow),
      tokens,
      working: workingNow,
      lifetime: lifetimeTotal(lifetime),
      lifetimeFloor: lifetime.floor
    }
    current = buildActivity(presenceSettings, workspace, agents, startedAt, { ...sessions, running: workingNow }, furnace)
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
        'No Discord application ID. Reset Settings → Plugins → Discord Rich Presence → Discord application ID to use the shared Orca app, or paste your own.'
    } else if (!ipc.connected) {
      tooltip = `Not connected${lastError ? `: ${lastError}` : ''}. Retrying every ${RECONNECT_MS / 1000}s. Click to pause.`
    } else {
      tone = 'success'
      tooltip = [current?.name, current?.details, current?.state, 'Click to pause'].filter(Boolean).join('\n')
    }
    await orca.host.call('statusBar.update', { id: ITEM, text, tone, tooltip, visible: true })
    await announce()
  }

  // --- Panel ----------------------------------------------------------------------------------

  let lastAnnounced = ''

  /** Orca's projects on every host, one per name and host. */
  let projectsCache: { at: number; projects: { name: string; hostId: string | null }[] } | null = null
  async function orcaProjects(): Promise<{ name: string; hostId: string | null }[]> {
    if (projectsCache && clock.now() - projectsCache.at < PROJECTS_MAX_AGE_MS) return projectsCache.projects
    const { projects } = await orca.host.call('project.list')
    projectsCache = { at: clock.now(), projects }
    return projects
  }

  async function listProjects(): Promise<{ name: string; host: string; learned?: boolean }[]> {
    try {
      const projects = await orcaProjects()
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
              name: current.name ?? null,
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
    await readWorking()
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
      await readWorking()
      await readSessions()
      await push()
    }),
    RECONNECT_MS
  )
  ;(timer as unknown as { unref?: () => void }).unref?.()
  // Busy or still warm: keep the furnace current. Idle and cold: the 15 s tick is enough.
  const furnaceTimer = setInterval(
    safely('furnace', async () => {
      if (!ipc.connected) return
      if (workingNow === 0 && recentTokens(meter, clock.now()) === 0) return
      await readTokens()
      await push()
    }),
    FURNACE_MS
  )
  ;(furnaceTimer as unknown as { unref?: () => void }).unref?.()
  stop = () => {
    clearInterval(timer)
    clearInterval(furnaceTimer)
    if (pending) clearTimeout(pending)
    pending = null
    try {
      ipc.setActivity(null)
    } catch {
      // Going away anyway.
    }
    ipc.close()
    void saveMeter(true)
  }
  void (async () => {
    const ctx = (await orca.host.call('workspace.readContext')) as Context
    if (context === null) {
      context = ctx
      workspace = await resolveWorkspace(context)
      agents = await readAgents()
    }
    await readWorking()
    await readSessions(true)
    await ensureConnected()
    await push()
  })().catch((error) => orca.log(`start: ${(error as Error).message}`))
}
