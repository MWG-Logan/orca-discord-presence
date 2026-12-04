// Projects on paired Orca servers. Orca's plugin API doesn't list a paired server's projects or
// workspaces, only the focused one's id: `<server id>::<path>`. The project is read from that
// path's worktree layout (`…/workspaces/<project>/<workspace>`) and remembered, so the panel can
// offer a switch for it. Pure: no I/O.

export interface RemoteWorkspace {
  serverId: string
  path: string
  /** Null when the path isn't in Orca's worktree layout; the workspace then stays hidden. */
  project: string | null
}

export interface LearnedProject {
  name: string
  host: string
  lastSeen: number
}

const REMOTE_ID = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})::(.+)$/i

export function parseRemoteWorkspace(workspaceId: string | undefined): RemoteWorkspace | null {
  const match = workspaceId ? REMOTE_ID.exec(workspaceId) : null
  if (!match) return null
  const path = match[2]
  const parts = path.split(/[\\/]+/).filter(Boolean)
  const at = parts.map((p) => p.toLowerCase()).lastIndexOf('workspaces')
  const project = at >= 0 && at + 2 < parts.length ? parts[at + 1] : null
  return { serverId: match[1].toLowerCase(), path, project }
}

export function remoteHost(serverId: string): string {
  return `runtime:${serverId}`
}

/** Adds or refreshes a learned project; at most `limit`, dropping the longest unseen. */
export function learn(list: readonly LearnedProject[], name: string, host: string, now: number, limit = 200): LearnedProject[] {
  const key = (p: { name: string; host: string }) => `${p.name.toLowerCase()}@${p.host.toLowerCase()}`
  const rest = list.filter((p) => key(p) !== key({ name, host }))
  return [{ name, host, lastSeen: now }, ...rest].sort((a, b) => b.lastSeen - a.lastSeen).slice(0, limit)
}

export function forget(list: readonly LearnedProject[], name: string, host: string): LearnedProject[] {
  return list.filter((p) => !(p.name.toLowerCase() === name.toLowerCase() && p.host.toLowerCase() === host.toLowerCase()))
}

/** Reads the stored list defensively. */
export function readLearned(value: unknown): LearnedProject[] {
  if (!Array.isArray(value)) return []
  return value.filter(
    (p): p is LearnedProject =>
      !!p && typeof p.name === 'string' && typeof p.host === 'string' && typeof p.lastSeen === 'number'
  )
}

/** Reads stored server names defensively: server id → name. */
export function readServerNames(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const out: Record<string, string> = {}
  for (const [id, name] of Object.entries(value)) if (typeof name === 'string' && name.trim()) out[id] = name.trim()
  return out
}
