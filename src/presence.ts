// Builds the Discord activity from what Orca knows about the focused workspace. Pure: no I/O.
import type { Activity } from './discordIpc'
import { describeFurnace, formatTokens } from './furnace'
import { isHidden } from './hidden'

export interface PresenceSettings {
  /** The activity's name: what follows the verb ("Playing Orca - Swimming in orca"). */
  nameTemplate: string
  /** The name with no workspace open. */
  idleName: string
  detailsTemplate: string
  stateTemplate: string
  hiddenRepos: string[]
  hiddenRepoName: string
  showElapsed: boolean
  statusDisplay: 'app' | 'details' | 'state'
  /** Discord's verb. Apps may only set these four; Streaming needs a stream URL. */
  activityType: ActivityType
  largeImage: string
  largeText: string
  /** Tokens per minute that makes the furnace roar (the top frame); 0 scales to your own peak. */
  furnaceFullBlast: number
}

/** The furnace's state: heat 0–5, tokens added in its window, and tokens ever. */
export interface FurnaceInfo {
  level: number
  tokens: number
  /** Every token seen on this computer; `lifetimeFloor` when older sessions were out of reach. */
  lifetime?: number
  lifetimeFloor?: boolean
  /** Agents working now: the hover says tokens are on their way before the first ones land. */
  working?: number
}

export const COLD: FurnaceInfo = { level: 0, tokens: 0 }

export type ActivityType = 'playing' | 'listening' | 'watching' | 'competing'

const ACTIVITY_TYPE = { playing: 0, listening: 2, watching: 3, competing: 5 } as const

export interface WorkspaceInfo {
  repo: string
  /** Orca's host id for the workspace (`local`, `ssh:…`, `runtime:…`); null is this computer. */
  host?: string | null
  /** Orca couldn't say which project this is; it's shown as hidden. */
  unknown?: boolean
  workspace: string
  branch: string
}

export interface AgentInfo {
  working: number
  waiting: number
  total: number
}

/** Agent sessions across all of Orca, from Agent Session History. */
export interface SessionStats {
  /** Agents working right now across Orca (status `working`). */
  running: number
  last24h: number
  /** Orca returned a partial list: the 24h figure is a floor. */
  truncated: boolean
}

export const NO_SESSIONS: SessionStats = { running: 0, last24h: 0, truncated: false }

export const DEFAULTS: PresenceSettings = {
  nameTemplate: 'Orca - Swimming in {repo}',
  idleName: 'Orca - Floating around',
  detailsTemplate: '{running} running · {sessions24h} sessions in 24h',
  stateTemplate: '{tokens} tokens in 10 min · {lifetime} lifetime',
  hiddenRepos: [],
  hiddenRepoName: 'the deep',
  showElapsed: true,
  statusDisplay: 'app',
  activityType: 'playing',
  largeImage: 'furnace_{heat}',
  largeText: '{furnace}',
  furnaceFullBlast: 0
}

/** "2 agents working", "1 agent waiting on me", "Agents idle", or "" with no agents. */
export function describeAgents(agents: AgentInfo): string {
  if (agents.working > 0) return `${agents.working} agent${agents.working === 1 ? '' : 's'} working`
  if (agents.waiting > 0) return `${agents.waiting} agent${agents.waiting === 1 ? '' : 's'} waiting`
  if (agents.total > 0) return 'Agents idle'
  return ''
}


/** Counts read as `27,583`; `+` marks a floor. */
export function formatCount(n: number, floor = false): string {
  return `${n.toLocaleString('en-US')}${floor ? '+' : ''}`
}

/** Fills `{repo}`, `{workspace}`, `{branch}`, `{agents}`, `{working}`, `{running}`,
 *  `{sessions24h}`, `{heat}`, `{tokens}`, `{lifetime}` and `{furnace}`; unknown names stay. */
export function fill(template: string, values: Record<string, string>): string {
  return template
    .replace(/\{(\w+)\}/g, (match, key: string) => (key in values ? values[key] : match))
    .replace(/\s+/g, ' ')
    .replace(/^[\s·|\-:,]+|[\s·|\-:,]+$/g, '')
}

/** Discord wants 2–128 characters per text field; anything shorter is left out. */
export function fitText(text: string): string | undefined {
  const trimmed = text.trim()
  if (trimmed.length < 2) return undefined
  return trimmed.length > 128 ? `${trimmed.slice(0, 127)}…` : trimmed
}

const STATUS_DISPLAY = { app: 0, state: 1, details: 2 } as const

export function buildActivity(
  settings: PresenceSettings,
  workspace: WorkspaceInfo | null,
  agents: AgentInfo,
  startedAt: number | null,
  sessions: SessionStats = NO_SESSIONS,
  furnace: FurnaceInfo = COLD
): Activity {
  const activity: Activity = {
    type: ACTIVITY_TYPE[settings.activityType],
    status_display_type: STATUS_DISPLAY[settings.statusDisplay]
  }
  const hidden = workspace ? Boolean(workspace.unknown) || isHidden(workspace.repo, workspace.host ?? null, settings.hiddenRepos) : false
  const values = {
    repo: !workspace ? '' : hidden ? settings.hiddenRepoName : workspace.repo,
    workspace: !workspace ? '' : hidden ? settings.hiddenRepoName : workspace.workspace,
    branch: !workspace || hidden ? '' : workspace.branch,
    agents: describeAgents(agents),
    working: String(agents.working),
    running: formatCount(sessions.running),
    sessions24h: formatCount(sessions.last24h, sessions.truncated),
    heat: String(furnace.level),
    tokens: formatTokens(furnace.tokens),
    lifetime: `${formatTokens(furnace.lifetime ?? 0)}${furnace.lifetimeFloor ? '+' : ''}`,
    furnace: describeFurnace(furnace.level)
  }
  // Empty leaves the name to Discord: the application's own ("Orca").
  activity.name = fitText(workspace ? fill(settings.nameTemplate, values) : fill(settings.idleName, values))
  activity.details = fitText(fill(settings.detailsTemplate, values))
  activity.state = fitText(fill(settings.stateTemplate, values))
  if (settings.showElapsed && startedAt !== null) activity.timestamps = { start: startedAt }
  // Asset keys and URLs only take {heat}; the rest of the placeholders make no sense there.
  const largeImage = settings.largeImage.trim().replace(/\{heat\}/g, values.heat)
  if (largeImage) {
    activity.assets = { large_image: largeImage }
    const largeText = fitText(fill(settings.largeText, values))
    if (largeText) activity.assets.large_text = largeText
  }
  // Leave out undefined keys so equal activities serialize equally.
  return JSON.parse(JSON.stringify(activity)) as Activity
}

/** Reads the plugin's settings defensively, falling back to defaults. */
export function readSettings(raw: Record<string, unknown>): PresenceSettings {
  const text = (key: keyof PresenceSettings): string =>
    typeof raw[key] === 'string' ? (raw[key] as string) : (DEFAULTS[key] as string)
  const display = raw.statusDisplay
  const type = typeof raw.activityType === 'string' ? raw.activityType.trim().toLowerCase() : ''
  return {
    nameTemplate: text('nameTemplate'),
    idleName: text('idleName'),
    detailsTemplate: text('detailsTemplate'),
    stateTemplate: text('stateTemplate'),
    hiddenRepos:
      typeof raw.hiddenRepos === 'string'
        ? raw.hiddenRepos
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : [],
    hiddenRepoName: text('hiddenRepoName') || DEFAULTS.hiddenRepoName,
    showElapsed: typeof raw.showElapsed === 'boolean' ? raw.showElapsed : DEFAULTS.showElapsed,
    statusDisplay: display === 'app' || display === 'state' || display === 'details' ? display : DEFAULTS.statusDisplay,
    activityType: type in ACTIVITY_TYPE ? (type as ActivityType) : DEFAULTS.activityType,
    largeImage: text('largeImage'),
    largeText: text('largeText'),
    furnaceFullBlast:
      typeof raw.furnaceFullBlast === 'number' && raw.furnaceFullBlast >= 0
        ? raw.furnaceFullBlast
        : DEFAULTS.furnaceFullBlast
  }
}

