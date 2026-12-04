// The hidden-projects list, as the `hiddenRepos` setting stores it (comma-separated):
//
//   orca              hidden on every host
//   orca@local        hidden only on this computer
//   orca@ssh:devbox   hidden only on that SSH host (any Orca host id: local, ssh:…, runtime:…)
//   *                 hide every project
//
// Names match case-insensitively. Pure: no I/O.

export interface HiddenEntry {
  name: string
  /** Null: every host. */
  host: string | null
}

const HOST_SUFFIX = /^(.+)@((?:local|ssh:|runtime:)[^,]*)$/i

export function parseEntry(entry: string): HiddenEntry {
  const text = entry.trim()
  const match = HOST_SUFFIX.exec(text)
  return match ? { name: match[1].trim(), host: match[2].trim() } : { name: text, host: null }
}

export function formatEntry(entry: HiddenEntry): string {
  return entry.host ? `${entry.name}@${entry.host}` : entry.name
}

/** A name as one list entry: commas would split it into several, so they go. */
export function cleanName(name: string): string {
  return name.replace(/,/g, ' ').replace(/\s+/g, ' ').trim()
}

const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase()

/** Whether a project on a host is hidden. A null host (Orca recorded none) is this computer. */
export function isHidden(name: string, host: string | null, list: readonly string[]): boolean {
  const where = host ?? 'local'
  return list.some((raw) => {
    if (raw.trim() === '*') return true
    const entry = parseEntry(raw)
    return same(entry.name, name) && (entry.host === null || same(entry.host, where))
  })
}

/** Hidden by a plain entry that covers every host. */
export function hiddenEverywhere(name: string, list: readonly string[]): boolean {
  return list.some((raw) => {
    const entry = parseEntry(raw)
    return entry.host === null && raw.trim() !== '*' && same(entry.name, name)
  })
}

/**
 * The list with one project on one host hidden or shown. Showing a project that a plain
 * (every-host) entry hides splits that entry, so the project's other hosts stay hidden.
 */
export function setHidden(
  list: readonly string[],
  name: string,
  host: string,
  hidden: boolean,
  /** Every host Orca has a project of this name on, for splitting a plain entry. */
  hostsWithName: readonly string[]
): string[] {
  const wasEverywhere = hiddenEverywhere(name, list)
  const rest = list.filter((raw) => {
    if (raw.trim() === '*') return true
    const entry = parseEntry(raw)
    if (!same(entry.name, name)) return true
    if (entry.host === null) return false // Rewritten below.
    return !same(entry.host, host)
  })
  const keep = (h: string) => rest.some((raw) => same(raw, formatEntry({ name, host: h })))
  if (wasEverywhere) {
    if (hidden) return [...rest, name] // Still hidden everywhere; nothing to split.
    for (const other of hostsWithName) {
      if (!same(other, host) && !keep(other)) rest.push(formatEntry({ name, host: other }))
    }
    return rest
  }
  return hidden ? [...rest, formatEntry({ name, host })] : rest
}

/** The list with `*` (hide everything) added or removed. */
export function setHideAll(list: readonly string[], hidden: boolean): string[] {
  const rest = list.filter((raw) => raw.trim() !== '*')
  return hidden ? [...rest, '*'] : rest
}

/**
 * How a host reads in the panel: `This computer`, `devbox (SSH)`, `Work PC (Orca server)`.
 * `serverNames` maps an Orca server's id to the name given it in the panel.
 */
export function hostLabel(host: string | null, serverNames: Record<string, string> = {}): string {
  if (!host || same(host, 'local')) return 'This computer'
  const [kind, ...rest] = host.split(':')
  const name = rest.join(':') || host
  if (same(kind, 'ssh')) return `${name} (SSH)`
  if (same(kind, 'runtime')) {
    const given = serverNames[name.toLowerCase()]
    if (given) return `${given} (Orca server)`
    return /^[0-9a-f-]{36}$/i.test(name) ? `Orca server ${name.slice(0, 8)}` : `${name} (Orca server)`
  }
  return host
}
