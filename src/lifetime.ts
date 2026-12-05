// Lifetime tokens: every token this computer's agent sessions have used. Pure: no I/O.
//
// Orca lists at most 200 sessions per call, so the first read only adds up the sessions it can
// reach; anything older is missed and the figure is marked as a floor (`+`). From then on each
// session's running total is kept, so growth is counted even across restarts, and a session that
// has been quiet a while is folded into `retired` to keep the stored list small.

export interface LifetimeRow {
  sessionId: string
  totalTokens: number
  updatedAt: number
}

export interface LifetimePage {
  sessions: readonly LifetimeRow[]
  /** Orca cut the page off: older sessions exist that it didn't list. */
  truncated: boolean
}

export interface Lifetime {
  /** Session id → [highest total seen, last updated]. */
  sessions: Record<string, [number, number]>
  /** Tokens from sessions folded out of `sessions`. */
  retired: number
  /** The newest `updatedAt` among retired sessions: rows no newer than this are already counted. */
  retiredUntil: number
  /** The newest `updatedAt` seen; null before the first read. */
  seenUntil: number | null
  /** Some sessions were never seen, so the total is a floor. */
  floor: boolean
}

/** A session quiet this long is retired: its total is kept, its entry dropped. */
export const RETIRE_AFTER_MS = 7 * 24 * 60 * 60 * 1000
/** At most this many sessions are tracked one by one; the quietest are retired first. */
export const MAX_TRACKED = 1000

export function emptyLifetime(): Lifetime {
  return { sessions: {}, retired: 0, retiredUntil: 0, seenUntil: null, floor: false }
}

/**
 * Adds what the pages show. A cut-off page whose oldest row is newer than anything seen before
 * means sessions slipped past unseen (the first read, or a long gap), so the total becomes a floor.
 */
export function observeLifetime(life: Lifetime, pages: readonly LifetimePage[], now: number): Lifetime {
  const sessions: Record<string, [number, number]> = { ...life.sessions }
  let floor = life.floor
  let seenUntil = life.seenUntil
  for (const page of pages) {
    const oldest = page.sessions.at(-1)
    if (page.truncated && oldest && (life.seenUntil === null || oldest.updatedAt > life.seenUntil)) floor = true
    for (const row of page.sessions) {
      const total = Number.isFinite(row.totalTokens) ? Math.max(0, row.totalTokens) : 0
      const known = sessions[row.sessionId]
      if (!known && row.updatedAt <= life.retiredUntil) continue // retired: already in `retired`
      sessions[row.sessionId] = [Math.max(known?.[0] ?? 0, total), Math.max(known?.[1] ?? 0, row.updatedAt)]
      seenUntil = Math.max(seenUntil ?? 0, row.updatedAt)
    }
  }
  let retired = life.retired
  let retiredUntil = life.retiredUntil
  const byAge = Object.entries(sessions).sort((a, b) => a[1][1] - b[1][1])
  let keep = byAge.length
  for (const [id, [total, updatedAt]] of byAge) {
    if (updatedAt >= now - RETIRE_AFTER_MS && keep <= MAX_TRACKED) break
    retired += total
    retiredUntil = Math.max(retiredUntil, updatedAt)
    delete sessions[id]
    keep--
  }
  return { sessions, retired, retiredUntil, seenUntil, floor }
}

export function lifetimeTotal(life: Lifetime): number {
  let sum = life.retired
  for (const [total] of Object.values(life.sessions)) sum += total
  return sum
}

/** Reads a stored lifetime defensively; anything malformed starts over. */
export function readLifetime(value: unknown): Lifetime {
  if (!value || typeof value !== 'object') return emptyLifetime()
  const raw = value as Partial<Lifetime>
  const sessions: Record<string, [number, number]> = {}
  if (raw.sessions && typeof raw.sessions === 'object') {
    for (const [id, entry] of Object.entries(raw.sessions)) {
      if (Array.isArray(entry) && typeof entry[0] === 'number' && entry[0] >= 0 && typeof entry[1] === 'number') {
        sessions[id] = [entry[0], entry[1]]
      }
    }
  }
  return {
    sessions,
    retired: typeof raw.retired === 'number' && raw.retired >= 0 ? raw.retired : 0,
    retiredUntil: typeof raw.retiredUntil === 'number' ? raw.retiredUntil : 0,
    seenUntil: typeof raw.seenUntil === 'number' ? raw.seenUntil : null,
    floor: raw.floor === true
  }
}
