# Discord Rich Presence for Orca

Shows what you're up to in Orca as your Discord status:

```
Playing Orca
Swimming in orca
7 running · 27,583 sessions in 24h
00:42 elapsed
```

That's the profile card. The member list shows **Playing Orca** under your name.

Discord only lets apps pick the verb from **Playing**, **Listening to**, **Watching** and
**Competing in** (Streaming needs a stream URL; custom statuses can't be set by apps), so
"Swimming in orca" can't be the verb. It's the first line under it. Settings to play with:

- **Verb**: `playing`, `listening`, `watching` or `competing`.
- **Member list shows**: `app` (Playing Orca), `details` (verb + top line) or `state`
  (verb + second line). With `watching`, `details` and a top line of `{repo}`, your member list
  reads **Watching orca**.

## Setup

None. The plugin ships with the shared **Orca** Discord application (`1578204994635567245`),
which holds the furnace art. Install it, approve its access, and keep the Discord desktop app
running.

To use your own name or art instead: make an application at
<https://discord.com/developers/applications> (only its Application ID is needed: no secret, bot
or OAuth), upload `assets/furnace_0.png` to `furnace_5.png` under **Rich Presence → Art Assets**,
and paste the ID into **Settings → Plugins → Discord Rich Presence → Discord application ID**.

Session counts come from Orca's Agent Session History (subagents left out), re-read on agent
activity at most once a minute. Orca lists 200 sessions per call, so when the newest 200 don't
reach back a full day the plugin also asks each workspace active that day and counts each
session once; if a workspace's own 200 still fall short, the count shows a `+`.

The status bar shows **Discord** in green once connected. Click it to pause or resume.
The Discord desktop app has to be running; the plugin retries every 15 seconds while it isn't.

## The furnace

The large image is a furnace your agents shovel tokens into. Its heat follows the tokens added
across every agent session over the last 10 minutes, read from each session's running total in
Orca's Agent Session History. Hover it for "1.2M tokens shoveled in (last 10 min)".

| Heat | Picture |
| --- | --- |
| 0 | Cold: embers and a wisp of smoke |
| 1 | Anything at all |
| 2 | From a hundredth of full blast |
| 3–4 | Log scale between |
| 5 | Full blast: flames out the chimney, tokens flying |

**Full blast** defaults to automatic: three quarters of your own busiest 10-minute rate, which
fades by half each week. That keeps the scale right whether a session's total counts cached
input (millions a minute) or not (tens of thousands). Set a fixed number of tokens per minute
instead in settings. The first read after Orca starts is only a baseline, so restarting doesn't
dump every session's lifetime total into the furnace.

`art/furnace.py` draws the frames (`python -I art/furnace.py`; needs Pillow, which only the art
script uses). To skip the upload, point **Large image** at hosted copies, e.g.
`https://raw.githubusercontent.com/<you>/orca-discord-presence/main/assets/furnace_{heat}.png`.

## Templates

**Top line** and **Second line** take these placeholders:

| Placeholder | Becomes |
| --- | --- |
| `{repo}` | The focused workspace's project (repo) name |
| `{workspace}` | The workspace's name in Orca's sidebar |
| `{branch}` | Its branch |
| `{agents}` | `2 agents working`, `1 agent waiting`, `Agents idle`, or nothing |
| `{working}` | The number of agents working in this workspace |
| `{running}` | Agent sessions running anywhere in Orca |
| `{sessions24h}` | Sessions running or active in the past 24 hours (Orca's Agent Session History; `+` when the list was cut off) |

A line that ends up shorter than two characters is left out, as Discord requires.

## Privacy

Discord friends and server members see your presence. Workspace names and branches often carry
client or ticket names, so the defaults only show `{repo}`.

Open the **Discord** panel in Orca's right sidebar to choose which projects may appear. It lists
every project on every host Orca reaches (this computer, SSH hosts and paired Orca servers), one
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

**Paired Orca servers** (another machine you work on through Orca) are a special case: Orca's
plugin API lists none of their projects or workspaces. The plugin learns a server's project when
you focus one of its workspaces, reading the project name from the workspace path
(`…/workspaces/<project>/<workspace>`), and adds a switch for it. Until then, and for any
workspace whose project can't be worked out, Discord shows "the deep" and no branch or workspace
name. Name each server under **Orca servers** in the panel; **Forget** drops a remembered project.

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
| `src/remote.ts` | Paired Orca server workspaces: project from the path, remembered projects |
| `src/panel.tsx` | The Discord sidebar panel: pause, preview, project switches |
| `src/protocol.ts` | Panel ↔ worker requests and events |
| `src/sessions.ts` | Running and 24h session counts across overlapping history pages |
| `src/furnace.ts` | Token meter, heat levels, auto full blast |
| `art/furnace.py` | Draws `assets/furnace_0.png` to `furnace_5.png` |
