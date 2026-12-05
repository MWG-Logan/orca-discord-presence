// Counts agent sessions from one or more `agent.listSessions` pages. Pure: no I/O.
import type { SessionStats } from './presence'

export interface SessionRow {
  sessionId: string
  running: boolean
  updatedAt: number
  createdAt: number | null
  totalTokens: number
}

export interface SessionPage {
  sessions: readonly SessionRow[]
  truncated: boolean
}

/** Whether a page was cut off while its oldest row (pages are newest first) is still after `since`. */
export function missedRecent(page: SessionPage, since: number): boolean {
  const oldest = page.sessions.at(-1)
  return page.truncated && oldest !== undefined && oldest.updatedAt >= since
}

/**
 * Sessions running or active since `since`, across pages that may
 * overlap (the global page and per-workspace pages): each session id counts once. `truncated`
 * when any page may have dropped a session from the window.
 */
export function countSessions(pages: readonly SessionPage[], since: number): Omit<SessionStats, 'running'> {
  const seen = new Map<string, SessionRow>()
  for (const page of pages) {
    for (const row of page.sessions) {
      const known = seen.get(row.sessionId)
      if (!known || row.updatedAt > known.updatedAt || (row.running && !known.running)) seen.set(row.sessionId, row)
    }
  }
  let last24h = 0
  for (const row of seen.values()) {
    // A session with its terminal still open counts as part of the day even if it's quiet.
    if (row.running || row.updatedAt >= since) last24h++
  }
  return { last24h, truncated: pages.some((page) => missedRecent(page, since)) }
}
