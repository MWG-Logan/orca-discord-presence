# Discord Rich Presence for Orca

Shows what you're up to in Orca as your Discord status:

```
Playing
Orca - Swimming in orca
7 running · 27,583 sessions in 24h
1.2M tokens in 10 min · 2.4B+ lifetime
00:42 elapsed
```

That's the profile card. The member list shows **Playing Orca - Swimming in orca** under your
name.

The bold name is normally the Discord application's ("Orca"); the plugin replaces it with
**Name** (`Orca - Swimming in {repo}`), so it changes with what you're in. Discord only lets
apps pick the verb from **Playing**, **Listening to**, **Watching** and **Competing in**
(Streaming needs a stream URL; custom statuses can't be set by apps), so "Swimming" can't be
the verb. Settings to play with:

- **Verb**: `playing`, `listening`, `watching` or `competing`.
- **Name**: with `watching` and a name of `{repo}`, your member list reads **Watching orca**.
  Empty shows the application's own name.
- **Member list shows**: `app` (verb + name), `details` (verb + first line) or `state`
  (verb + second line).

## Install

**In Orca:** open **Settings → Plugins**, choose **Add plugin → From a Git URL…**, paste
`https://github.com/MWG-Logan/orca-discord-presence` into **Repository URL** and click
**Install**. Orca shows what the plugin can access; click **Enable plugin** to turn it on.

**From a terminal:**

```sh
orca plugin install MWG-Logan/orca-discord-presence
```

It stops to show what the plugin can access and prints the command to approve it; run that.

Either way Orca installs the newest release tag. Keep the Discord desktop app running; the
plugin connects to it on this computer and retries every 15 seconds while it isn't open.

## Update

When a new release is out, its row under **Settings → Plugins** says *update available*: click
**Update** on it, or **Update all…**. From a terminal:

```sh
orca plugin update mwg-logan.discord-presence
```

A release that asks for no new access updates without asking again. One that does shows
**Approve & update** with exactly what changed.

## Setup

None. The plugin ships with the shared **Orca** Discord application (`1578204994635567245`),
which holds the furnace art.

To use your own name or art instead: make an application at
<https://discord.com/developers/applications> (only its Application ID is needed: no secret, bot
or OAuth), upload `assets/furnace_0.png` to `furnace_5.png` under **Rich Presence → Art Assets**,
and paste the ID into **Settings → Plugins → Discord Rich Presence → Discord application ID**.

The status bar shows **Discord** in green once connected. Click it to pause or resume.

## What the numbers mean

**Running** (`{running}`) is agents whose status is *working* right now, across every workspace
Orca lists, re-checked on every agent status change and every 15 seconds. An agent idling at its
prompt or waiting on you doesn't count.

**Sessions in 24h** (`{sessions24h}`) is sessions running or active in the past day, from Orca's
Agent Session History (subagents left out), re-read at most every 30 seconds. Orca lists 200
sessions per call, so when the newest 200 don't reach back a full day the plugin also asks each
workspace active that day and counts each session once; if a workspace's own 200 still fall
short, the count shows a `+`.

**Lifetime** (`{lifetime}`) is every token this computer's agent sessions have used, the sum of
each session's running total in Agent Session History. Orca lists at most 200 sessions per call,
so the first count adds up the newest 200 overall plus the newest 200 in each workspace; when
that can't reach back to your first session, the figure is a floor and shows a `+` for good.
From then on the plugin keeps each session's total, so growth is counted even across restarts.
Like the furnace, it counts whatever Orca records per session, which may include cached input.

None of these include agents on remote hosts: Orca doesn't show plugins their workspaces or
sessions, so each computer counts its own.

## The furnace

The large image is a furnace your agents shovel tokens into. Its heat follows the tokens added
across every agent session over the last 10 minutes, read from each session's running total in
Orca's Agent Session History. Hover it for its heat, like "Heat 3/5: burning"; the second line
has the token count.
Cold means no usage the plugin can see: no agent working and no tokens added in the window.
While any agent is working the furnace shows at least embers ("Heat 1/5: embers"),
even before the first tokens reach Orca's session history, and while agents work or the furnace
is still warm it re-reads token totals every 5 seconds. Agents on remote hosts don't count:
Orca shows plugins neither their status nor their sessions.

| Heat | Hover | When |
| --- | --- | --- |
| 0 | cold | No agent working, no tokens in the window |
| 1 | embers | An agent working, or any tokens at all |
| 2 | glowing | From a hundredth of full blast |
| 3 | burning | Log scale between |
| 4 | roaring | Log scale between |
| 5 | full blast | Full blast: flames out the chimney, tokens flying |

**Full blast** defaults to automatic: three quarters of your own busiest 10-minute rate, which
fades by half each week. That keeps the scale right whether a session's total counts cached
input (millions a minute) or not (tens of thousands). Set a fixed number of tokens per minute
instead in settings.

The rolling window is saved every 30 seconds, so a restart of Orca or the plugin keeps the
furnace's heat. After a longer break (past the 10-minute window) the first read is only a
baseline, so restarting never dumps every session's lifetime total into the furnace.

`art/furnace.py` draws the frames (`python -I art/furnace.py`; needs Pillow, which only the art
script uses). To skip the upload, point **Large image** at hosted copies, e.g.
`https://raw.githubusercontent.com/<you>/orca-discord-presence/main/assets/furnace_{heat}.png`.

## Templates

**Name**, **First line** and **Second line** take these placeholders:

| Placeholder | Becomes |
| --- | --- |
| `{repo}` | The focused workspace's project (repo) name |
| `{workspace}` | The workspace's name in Orca's sidebar |
| `{branch}` | Its branch |
| `{agents}` | `2 agents working`, `1 agent waiting`, `Agents idle`, or nothing |
| `{working}` | The number of agents working in this workspace |
| `{running}` | Agents actively working anywhere in Orca: status *working*, not idle or waiting on you |
| `{sessions24h}` | Sessions running or active in the past 24 hours (Orca's Agent Session History; `+` when the list was cut off) |
| `{tokens}` | Tokens added in the last 10 minutes, the furnace's window: `1.2M` |
| `{lifetime}` | Tokens ever, on this computer: `2.4B` (`+` when older sessions were out of reach) |

A line that ends up shorter than two characters is left out, as Discord requires. With no
workspace open the name is **Name with no workspace open** (`Orca - Floating around`).

## Privacy

Discord friends and server members see your presence. Workspace names and branches often carry
client or ticket names, so the defaults only show `{repo}`.

Open the **Discord** panel in Orca's right sidebar to choose which projects may appear. It lists
every project on every host Orca reaches (this computer, SSH hosts and remote hosts), one
switch per project per host, plus **Hide every project**. A hidden project reads as "Swimming in
the deep" with no branch or workspace name. The panel also pauses the presence and shows exactly
what Discord is showing now.

The panel edits the **Hidden repos** setting, which you can also type by hand:

| Entry | Hides |
| --- | --- |
| `ClientCo` | ClientCo on every host, including ones added later |
| `ClientCo@local` | Only the copy on this computer |
| `ClientCo@ssh:devbox` | Only the copy on that SSH host (any Orca host id: `local`, `ssh:…`, `runtime:…`) |
| `*` | Every project |

Turning one host's copy back on in the panel splits an every-host entry, so its other hosts stay
hidden.

**Remote hosts** (another machine running Orca that you work on from this one) are a special case: Orca's
plugin API lists none of their projects or workspaces. The plugin learns a server's project when
you focus one of its workspaces, reading the project name from the workspace path
(`…/workspaces/<project>/<workspace>`), and adds a switch for it. Until then, and for any
workspace whose project can't be worked out, Discord shows "the deep" and no branch or workspace
name. Name each one under **Remote hosts** in the panel; **Forget** drops a remembered project.

## Develop

```sh
orca plugin test .          # src/*.test.ts: templates, frames, worker over a mock host and fake Discord
npx -p typescript tsc -p .  # type-check against .orca/types (orca plugin types . writes them)
orca plugin dev watch .     # load into Orca with hot reload; needs your approval of its access
```

| File | Holds |
| --- | --- |
| `src/worker.ts` | Orca events, status bar item, commands, send throttling (Discord allows ~5 updates / 20 s) |
| `src/discordIpc.ts` | Discord's local IPC protocol: pipe discovery, framing, handshake, `SET_ACTIVITY` |
| `src/presence.ts` | Settings → Discord activity (templates, text limits) |
| `src/hidden.ts` | The hidden-projects list: per-host and every-host entries |
| `src/remote.ts` | Remote host workspaces: project from the path, remembered projects |
| `src/panel.tsx` | The Discord sidebar panel: pause, preview, project switches |
| `src/protocol.ts` | Panel ↔ worker requests and events |
| `src/sessions.ts` | Running and 24h session counts across overlapping history pages |
| `src/furnace.ts` | Token meter, heat levels, auto full blast |
| `src/lifetime.ts` | Lifetime token count: per-session totals, floor detection, retiring quiet sessions |
| `art/furnace.py` | Draws `assets/furnace_0.png` to `furnace_5.png` |
