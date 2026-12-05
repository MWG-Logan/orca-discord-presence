// The Discord panel: pause, what Discord shows now, and which projects may appear there.
// The worker owns the settings and the connection; this only asks it.
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  EmptyState,
  IconButton,
  Input,
  KeyValue,
  List,
  ListItem,
  plugin,
  read,
  Row,
  set,
  Skeleton,
  Stack,
  Switch,
  Text,
  type PanelContext,
  type PresenceState
} from 'orca'
import './protocol'

const state = atom<PresenceState | null>(null)
const filter = atom('')
/** Server names being typed, by host. */
const serverDrafts = atom<Record<string, string>>({})

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('presence.changed', (next) => set(state, next)))
  void plugin.request('presence.get').then((next) => set(state, next))
}

async function ask(task: Promise<PresenceState>): Promise<void> {
  set(state, await task)
}

function Status({ current }: { current: PresenceState }) {
  const status = !current.enabled ? 'Paused' : current.connected ? 'Connected' : 'Not connected'
  const tone = !current.enabled ? 'neutral' : current.connected ? 'success' : 'warning'
  const preview = current.preview
  return (
    <Card title="Discord">
      <Stack gap="sm">
        <Row gap="xs" justify="between">
          <Switch
            label="Show my Orca activity"
            checked={current.enabled}
            onChange={(enabled) => void ask(plugin.request('presence.setEnabled', { enabled }))}
          />
          <Badge tone={tone}>{status}</Badge>
        </Row>
        {current.enabled && !current.connected && current.lastError ? (
          <Text tone="warning" size="sm">{`${current.lastError}. Retrying every 15 seconds.`}</Text>
        ) : null}
        {current.enabled && preview ? (
          <KeyValue
            items={[
              { label: 'Name', value: preview.name ?? 'Orca' },
              { label: 'First line', value: preview.details ?? '—' },
              { label: 'Second line', value: preview.state ?? '—' },
              { label: 'Image', value: preview.hover ?? preview.image ?? '—' },
              ...(current.discordUser ? [{ label: 'As', value: current.discordUser }] : [])
            ]}
          />
        ) : null}
      </Stack>
    </Card>
  )
}

function Projects({ current }: { current: PresenceState }) {
  const query = read(filter).trim().toLowerCase()
  const shown = current.projects.filter(
    (p) => !query || p.name.toLowerCase().includes(query) || p.hostLabel.toLowerCase().includes(query)
  )
  return (
    <Card
      title="Projects on Discord"
      description="Each project on each host, SSH and remote hosts included. Hidden ones show as “the deep”, with no branch or workspace name."
    >
      <Stack gap="sm">
        <Switch
          label="Hide every project"
          checked={current.hideAll}
          onChange={(hidden) => void ask(plugin.request('presence.setHideAll', { hidden }))}
        />
        {current.projects.length > 8 ? (
          <Input label="Filter projects" labelHidden placeholder="Filter projects" value={read(filter)} onChange={(v) => set(filter, v)} />
        ) : null}
        {current.projects.length === 0 ? (
          <EmptyState title="No projects yet" description="Add a project to Orca and it shows up here." />
        ) : shown.length === 0 ? (
          <Text muted size="sm">No project matches.</Text>
        ) : (
          <List label="Projects">
            {shown.map((project) => (
              <ListItem
                key={`${project.name}@${project.host ?? '*'}`}
                title={project.name}
                description={
                  [
                    current.multipleHosts || project.host === null || project.missing ? project.hostLabel : null,
                    project.missing ? 'No longer in Orca' : null,
                    project.current ? 'You are here' : null,
                    project.everywhere && !project.missing ? 'Hidden on every host' : null
                  ]
                    .filter(Boolean)
                    .join(' · ') || undefined
                }
                icon={project.hidden || current.hideAll ? 'remove' : 'check'}
                current={project.current}
              >
                <Switch
                  key={`show:${project.name}@${project.host ?? '*'}`}
                  label="On Discord"
                  checked={!project.hidden && !current.hideAll}
                  disabled={current.hideAll}
                  onChange={(show) =>
                    void ask(
                      plugin.request('presence.setHidden', { name: project.name, host: project.host, hidden: !show })
                    )
                  }
                />
              </ListItem>
            ))}
          </List>
        )}
      </Stack>
    </Card>
  )
}

function Servers({ current }: { current: PresenceState }) {
  if (!current.servers.length) return null
  const drafts = read(serverDrafts)
  return (
    <Card
      title="Remote hosts"
      description="Orca doesn't tell plugins what's on a remote host, so its projects show up here as you visit them. Name each host to tell them apart."
    >
      <Stack gap="sm">
        {current.servers.map((server) => (
          <Stack key={server.host} gap="xs">
          <Row gap="xs">
            <Input
              label={`Name for ${server.label}`}
              placeholder={server.label}
              maxLength={40}
              value={drafts[server.host] ?? server.name}
              onChange={(v) => set(serverDrafts, { ...read(serverDrafts), [server.host]: v })}
              onSubmit={(v) => void ask(plugin.request('presence.nameServer', { host: server.host, name: v }))}
            />
            <Button
              variant="outline"
              onPress={() =>
                void ask(
                  plugin.request('presence.nameServer', {
                    host: server.host,
                    name: read(serverDrafts)[server.host] ?? server.name
                  })
                )
              }
            >
              Save
            </Button>
          </Row>
          {current.projects
            .filter((p) => p.learned && p.host === server.host)
            .map((p) => (
              <Row key={`learned:${p.name}`} gap="xs" justify="between">
                <Text size="sm" muted>
                  {p.name}
                </Text>
                <IconButton
                  icon="close"
                  size="sm"
                  variant="ghost"
                  label={`Forget ${p.name}`}
                  tooltip="Forget this project. It comes back next time you open one of its workspaces."
                  onPress={() => void ask(plugin.request('presence.forget', { name: p.name, host: server.host }))}
                />
              </Row>
            ))}
          </Stack>
        ))}
      </Stack>
    </Card>
  )
}

export default function Panel() {
  const current = read(state)
  if (!current) return <Skeleton lines={5} label="Loading Discord presence" />
  return (
    <Stack gap="md">
      <Status current={current} />
      {current.enabled ? null : (
        <Callout tone="neutral">
          <Text>Discord shows nothing from Orca while paused.</Text>
        </Callout>
      )}
      <Projects current={current} />
      <Servers current={current} />
    </Stack>
  )
}
