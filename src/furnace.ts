// The furnace: how many tokens agents shoveled in lately, and how hot that makes it. Pure: no I/O.
//
// Orca's session history gives each session's running `totalTokens`. The meter remembers the last
// total per session and records each increase, so the rate covers every session at once.

export const WINDOW_MS = 10 * 60_000
/** Frames run furnace_0 (cold) to furnace_5 (inferno). */
export const MAX_LEVEL = 5

export interface MeterRow {
  sessionId: string
  totalTokens: number
  createdAt: number | null
  updatedAt: number
}

export interface Meter {
  /** Last seen total per session. */
  totals: Record<string, number>
  /** [time, tokens added] samples inside the window, oldest first. */
  samples: [number, number][]
  /** When the meter first read the history; sessions older than this count from their total then. */
  since: number | null
}

/** Reads a stored meter defensively; anything malformed starts empty. */
export function readMeter(value: unknown): { meter: Meter; savedAt: number } | null {
  if (!value || typeof value !== 'object') return null
  const { meter, savedAt } = value as { meter?: Partial<Meter>; savedAt?: unknown }
  if (!meter || typeof savedAt !== 'number') return null
  const totals: Record<string, number> = {}
  if (meter.totals && typeof meter.totals === 'object') {
    for (const [id, n] of Object.entries(meter.totals)) if (typeof n === 'number' && n >= 0) totals[id] = n
  }
  const samples = Array.isArray(meter.samples)
    ? meter.samples.filter(
        (s): s is [number, number] => Array.isArray(s) && typeof s[0] === 'number' && typeof s[1] === 'number' && s[1] >= 0
      )
    : []
  const since = typeof meter.since === 'number' ? meter.since : null
  return { meter: { totals, samples, since }, savedAt }
}

/**
 * The meter to start from after a restart: the saved one while its window is still current, so
 * the furnace keeps its heat; else a fresh one that takes a new baseline.
 */
export function resumeMeter(stored: { meter: Meter; savedAt: number } | null, now: number): Meter {
  if (!stored || now - stored.savedAt > WINDOW_MS || stored.savedAt > now) return emptyMeter()
  return stored.meter
}

export function emptyMeter(): Meter {
  return { totals: {}, samples: [], since: null }
}

/**
 * Records what was added since the last read. The first read only takes a baseline, so starting
 * Orca doesn't dump every session's lifetime total into the furnace at once. A session first seen
 * later counts in full if it started after the baseline (it's new), else from now on.
 */
export function observe(meter: Meter, rows: readonly MeterRow[], now: number): Meter {
  const totals: Record<string, number> = { ...meter.totals }
  let added = 0
  for (const row of rows) {
    const total = Number.isFinite(row.totalTokens) ? Math.max(0, row.totalTokens) : 0
    const previous = totals[row.sessionId]
    if (previous !== undefined) {
      if (total > previous) added += total - previous
    } else if (meter.since !== null && (row.createdAt ?? row.updatedAt) >= meter.since) {
      added += total
    }
    totals[row.sessionId] = previous === undefined ? total : Math.max(previous, total)
  }
  const samples = meter.samples.filter(([at]) => at > now - WINDOW_MS)
  if (added > 0) samples.push([now, added])
  return { totals, samples, since: meter.since ?? now }
}

/** Tokens added inside the window ending `now`. */
export function recentTokens(meter: Meter, now: number): number {
  return meter.samples.reduce((sum, [at, n]) => (at > now - WINDOW_MS ? sum + n : sum), 0)
}

/**
 * Heat 0–5 from tokens per minute: 0 is nothing, 1 anything, 2 from a hundredth of `fullBlast`,
 * 5 at `fullBlast`, with 3 and 4 spaced evenly (log scale) between.
 */
export function heatLevel(tokensPerMinute: number, fullBlast: number): number {
  if (!(tokensPerMinute > 0)) return 0
  const top = Math.max(100, fullBlast)
  const low = top / 100
  if (tokensPerMinute < low) return 1
  if (tokensPerMinute >= top) return MAX_LEVEL
  const t = Math.log(tokensPerMinute / low) / Math.log(top / low) // 0..1
  return Math.min(MAX_LEVEL - 1, 2 + Math.floor(t * 3))
}

/**
 * Heat for the frame: the token rate's level, but never cold (0) while an agent is working.
 * Cold means no usage at all; agent status changes at once, while token totals reach Orca's
 * session history only as transcripts are written.
 */
export function furnaceLevel(rate: number, fullBlast: number, working: number): number {
  return Math.max(heatLevel(rate, fullBlast), working > 0 ? 1 : 0)
}

/** The busiest rate seen, fading by half each week so an old spike doesn't keep it cold. */
export interface Peak {
  rate: number
  at: number
}

const PEAK_HALF_LIFE_MS = 7 * 24 * 60 * 60 * 1000
/** Auto never scales below this, so the first quiet minutes don't read as an inferno. */
export const AUTO_FLOOR = 20_000

export function fadedPeak(peak: Peak | null, now: number): number {
  if (!peak) return 0
  return peak.rate * Math.pow(0.5, Math.max(0, now - peak.at) / PEAK_HALF_LIFE_MS)
}

/** The new peak after seeing `rate` (tokens per minute) at `now`. */
export function notePeak(peak: Peak | null, rate: number, now: number): Peak | null {
  return rate > fadedPeak(peak, now) ? { rate, at: now } : peak
}

/** Full blast: the setting when it's set (> 0), else three quarters of the faded peak. */
export function fullBlastFor(setting: number, peak: Peak | null, now: number): number {
  if (setting > 0) return setting
  return Math.max(AUTO_FLOOR, fadedPeak(peak, now) * 0.75)
}

/** Reads a stored peak defensively. */
export function readPeak(value: unknown): Peak | null {
  if (!value || typeof value !== 'object') return null
  const { rate, at } = value as Partial<Peak>
  return typeof rate === 'number' && typeof at === 'number' && rate > 0 ? { rate, at } : null
}

/** `950`, `12.3K`, `1.2M`, `3.4B`. */
export function formatTokens(n: number): string {
  const units: [number, string][] = [
    [1e9, 'B'],
    [1e6, 'M'],
    [1e3, 'K']
  ]
  for (const [size, unit] of units) {
    if (n >= size) {
      const value = n / size
      return `${value >= 100 ? Math.round(value) : Number(value.toFixed(1))}${unit}`
    }
  }
  return String(Math.round(n))
}

/** What each heat level looks like, cold to full blast. */
export const HEAT_NAMES = ['cold', 'embers', 'glowing', 'burning', 'roaring', 'full blast'] as const

/** The hover text under the furnace: "Heat 3/5: burning". */
export function describeFurnace(level: number): string {
  const heat = Math.max(0, Math.min(MAX_LEVEL, Math.round(level)))
  return `Heat ${heat}/${MAX_LEVEL}: ${HEAT_NAMES[heat]}`
}
