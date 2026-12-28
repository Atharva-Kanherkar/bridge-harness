// Settings > Slack: connect the person's own Slack app from this Mac, link the
// one person it takes orders from, and choose what each channel and teammate
// can reach. The tokens and the key go in and never come back out.
import { useCallback, useEffect, useRef, useState } from "react";
import { Hash, MessagesSquare, UserRound } from "lucide-react";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import { SkeletonRows } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { SlackDirectory, SlackStatus } from "../../protocol/generated/protocol";
import type { Project } from "../../types";
import { SLACK_MANIFEST } from "../../slackManifest";
import { GhostButton, LabelledField, PrimaryButton, Select, SettingsBlockRow, SettingsGroup, SettingsPage, SettingsRow, StatusPill, TextButton } from "./kit";

export type SlackApi = Pick<typeof bridgeApi, "slackStatus" | "connectSlack" | "disconnectSlack" | "slackDirectory" | "setSlackChannel" | "setSlackPerson" | "setSlackTeamKey" | "onStateChanged">;

const DESCRIPTION = "Ask Bridge from Slack, and approve work there. This Mac has to be on, with Bridge open.";

function connectionPill(status: SlackStatus) {
  if (status.state === "connected") return <StatusPill tone="success">Connected</StatusPill>;
  if (status.state === "failed") return <StatusPill tone="destructive">Not connected</StatusPill>;
  return <StatusPill>Connecting</StatusPill>;
}

export function SlackPage({ api = bridgeApi, projects = [] }: { api?: SlackApi; projects?: readonly Pick<Project, "id" | "name">[] }) {
  const [status, setStatus] = useState<SlackStatus>();
  const [directory, setDirectory] = useState<SlackDirectory>();
  const [directoryFailure, setDirectoryFailure] = useState<string>();
  const [failure, setFailure] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [replacing, setReplacing] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const alive = useRef(true);
  const ticket = useRef(0);

  const read = useCallback(() => {
    const mine = ++ticket.current;
    const current = () => alive.current && mine === ticket.current;
    return api.slackStatus().then(
      next => { if (current()) setStatus(next); },
      error => { if (current()) setFailure(friendlyError(error, "Couldn't read the Slack connection.")); },
    );
  }, [api]);

  useEffect(() => {
    alive.current = true;
    void read();
    let off: (() => void) | undefined;
    void api.onStateChanged(() => void read()).then(stop => { if (alive.current) off = stop; else stop(); });
    return () => { alive.current = false; off?.(); };
  }, [api, read]);

  const workspaceId = status?.owner && status.state === "connected" ? status.workspace?.id : undefined;
  const readDirectory = useCallback(() => api.slackDirectory().then(
    next => {
      if (!alive.current) return;
      setDirectory(next);
      setDirectoryFailure(undefined);
    },
    error => { if (alive.current) setDirectoryFailure(friendlyError(error, "Couldn't read your Slack channels and people.")); },
  ), [api]);
  useEffect(() => {
    if (workspaceId) void readDirectory();
  }, [workspaceId, readDirectory]);

  const run = async (work: () => Promise<SlackStatus>, wrong: string): Promise<boolean> => {
    setBusy(true);
    setFailure(undefined);
    try {
      const next = await work();
      ticket.current++;
      if (alive.current) setStatus(next);
      return true;
    } catch (error) {
      if (alive.current) setFailure(friendlyError(error, wrong));
      return false;
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  const problem = failure && <SettingsRow label="That did not work" description={failure} control={<TextButton onClick={() => { setFailure(undefined); void read(); }}>Dismiss</TextButton>} />;

  if (!status) {
    return <SettingsPage title="Slack" description={DESCRIPTION}>
      {failure ? <SettingsGroup>{problem}</SettingsGroup> : <SkeletonRows label="Loading Slack" rows={3} trailing />}
    </SettingsPage>;
  }

  const { workspace, owner } = status;
  const connect = async (appToken: string, botToken: string) => {
    const done = await run(() => api.connectSlack({ appToken, botToken }), "Couldn't connect Slack.");
    if (done) setReplacing(false);
    return done;
  };

  if (!workspace) {
    return <SettingsPage title="Slack" description={DESCRIPTION}>
      <SettingsGroup anchor="slack-connect" label="Connect your Slack app" note={status.canSave ? "Kept in your macOS Keychain" : undefined}>
        {problem}
        {status.canSave ? <>
          <ManifestRow />
          <TokenForm busy={busy} onConnect={connect} />
        </> : <SettingsRow label="Not available in this build" description="Bridge keeps the Slack tokens in the macOS Keychain, which this build does not have." />}
      </SettingsGroup>
    </SettingsPage>;
  }

  return <SettingsPage title="Slack" description={DESCRIPTION}>
    <SettingsGroup anchor="slack-connect" label="Connection">
      {problem}
      <SettingsRow
        lead={<MessagesSquare size={16} strokeWidth={1.7} aria-hidden="true" />}
        label={workspace.name}
        adornment={connectionPill(status)}
        description={status.lastError ?? (owner ? `@${workspace.botName} takes orders from ${owner.name}` : `The bot is @${workspace.botName}`)}
        control={<>
          <TextButton disabled={busy} onClick={() => setReplacing(open => !open)}>{replacing ? "Cancel" : "Change tokens"}</TextButton>
          <TextButton tone="destructive" disabled={busy} onClick={() => setLeaving(true)}>Disconnect</TextButton>
        </>}
      />
      {status.missingScopes?.length ? <UpdateAppRow missing={status.missingScopes} /> : null}
      {replacing && <TokenForm busy={busy} onConnect={connect} />}
      {!owner && status.linkCode && <SettingsBlockRow
        anchor="slack-link"
        label="Link yourself"
        description={`Send this code to @${workspace.botName} in a direct message. Whoever sends it can use your projects from Slack, so do not share it.`}
        action={<CopyButton text={status.linkCode} label="Copy code" />}
      >
        <span className="select-text font-mono text-title">{status.linkCode}</span>
      </SettingsBlockRow>}
    </SettingsGroup>

    {owner && <>
      <ChannelsGroup status={status} directory={workspaceId ? directory : undefined} failure={directoryFailure} onRetry={() => void readDirectory()} projects={projects} busy={busy}
        onSet={(channelId, projectId) => run(() => api.setSlackChannel({ channelId, projectId }), "Couldn't change the channel.")} />
      <PeopleGroup status={status} owner={owner.name} directory={workspaceId ? directory : undefined} busy={busy}
        onSet={(personId, allowed) => run(() => api.setSlackPerson({ personId, allowed }), "Couldn't change who may ask.")}
        onKey={key => run(() => api.setSlackTeamKey({ key }), "Couldn't save the Claude API key.")} />
      <SettingsGroup label="In Slack">
        <SettingsRow label="Ask a question" description={`Send @${workspace.botName} a direct message, or mention it in a channel. The answer appears in a thread while it is written. Reply in that thread to follow up. When other people write there too, mention it again.`} />
        {status.streamError && <SettingsRow label="Answers appear when complete" description={status.streamError} />}
        <SettingsRow label="Ask for a change" description="Bridge replies with a plan. After you press Approve it works in a new worktree and opens a draft pull request." />
        <SettingsRow label="Stop or get help" description="Send stop or help, or press Stop on an answer. A direct message outside a thread starts a new conversation." />
      </SettingsGroup>
    </>}

    <Dialog open={leaving} onOpenChange={setLeaving}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Disconnect {workspace.name}?</DialogTitle>
          <DialogDescription>The bot stops answering. Bridge deletes the tokens and the API key from the Keychain, and forgets these channels and people. Your chats stay.</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="ghost" onClick={() => setLeaving(false)}>Cancel</Button>
          <Button variant="destructive" disabled={busy} onClick={() => void run(() => api.disconnectSlack(), "Couldn't disconnect Slack.").then(() => setLeaving(false))}>Disconnect</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </SettingsPage>;
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [said, setSaid] = useState<string>();
  const copy = () => navigator.clipboard.writeText(text).then(() => setSaid("Copied"), () => setSaid("Couldn't copy"));
  return <GhostButton onClick={() => void copy()}>{said ?? label}</GhostButton>;
}

function ManifestRow() {
  return <SettingsRow
    label="Create the Slack app"
    description={<>At <a href="https://api.slack.com/apps" target="_blank" rel="noreferrer" className="underline decoration-border underline-offset-2 hover:text-foreground">api.slack.com/apps</a>, choose Create New App, From a manifest, and paste this one. Then install it to your workspace.</>}
    control={<CopyButton text={JSON.stringify(SLACK_MANIFEST, null, 2)} label="Copy manifest" />}
  />;
}

function UpdateAppRow({ missing }: { missing: string[] }) {
  return <SettingsRow
    label="Update the Slack app"
    description={`The app lacks the permission ${missing.join(", ")}. At api.slack.com/apps, open the app, choose App Manifest, and add what this manifest has. Keep anything else the app has. Save, install the app again, then connect again.`}
    control={<CopyButton text={JSON.stringify(SLACK_MANIFEST, null, 2)} label="Copy manifest" />}
  />;
}

function TokenForm({ busy, onConnect }: { busy: boolean; onConnect: (appToken: string, botToken: string) => Promise<boolean> }) {
  const [appToken, setAppToken] = useState("");
  const [botToken, setBotToken] = useState("");
  const ready = Boolean(appToken.trim() && botToken.trim()) && !busy;
  return <SettingsBlockRow label="Paste its two tokens" description="The app token is under Basic Information, App-Level Tokens, with the scope connections:write. The bot token is under Install App.">
    <form className="space-y-3" onSubmit={event => { event.preventDefault(); if (ready) void onConnect(appToken.trim(), botToken.trim()); }}>
      <LabelledField label="App token" type="password" placeholder="xapp-…" value={appToken} onChange={setAppToken} disabled={busy} mono />
      <LabelledField label="Bot token" type="password" placeholder="xoxb-…" value={botToken} onChange={setBotToken} disabled={busy} mono />
      <PrimaryButton type="submit" busy={busy} disabled={!ready}>Connect</PrimaryButton>
    </form>
  </SettingsBlockRow>;
}

function ChannelsGroup({ status, directory, failure, onRetry, projects, busy, onSet }: {
  status: SlackStatus;
  directory?: SlackDirectory;
  failure?: string;
  onRetry: () => void;
  projects: readonly Pick<Project, "id" | "name">[];
  busy: boolean;
  onSet: (channelId: string, projectId?: string) => Promise<boolean>;
}) {
  const [channel, setChannel] = useState("");
  const chosen = status.channels ?? [];
  const options = projects.map(project => ({ value: project.id, label: project.name }));
  const free = (directory?.channels ?? []).filter(candidate => !chosen.some(taken => taken.id === candidate.id));
  return <SettingsGroup anchor="slack-channels" label="Channels" note="A channel reads one project, and never your notes or chats">
    {chosen.map(item => <SettingsRow
      key={item.id}
      lead={<Hash size={16} strokeWidth={1.7} aria-hidden="true" />}
      label={item.name}
      control={<>
        <Select label={`Project for ${item.name}`} value={item.projectId} options={options} placeholder="Project removed" disabled={busy} onChange={projectId => void onSet(item.id, projectId)} />
        <TextButton ariaLabel={`Remove ${item.name}`} disabled={busy} onClick={() => void onSet(item.id)}>Remove</TextButton>
      </>}
    />)}
    {failure && <SettingsRow label="Couldn't read Slack" description={failure} control={<TextButton onClick={onRetry}>Try again</TextButton>} />}
    {!failure && !directory && <SettingsRow label="Reading your channels" description="Available while Slack is connected." />}
    {directory && free.length === 0 && <SettingsRow label={chosen.length ? "No other channels" : "The bot is in no channel yet"} description="Invite the bot to a channel in Slack, then check again." control={<TextButton onClick={onRetry}>Check again</TextButton>} />}
    {free.length > 0 && projects.length === 0 && <SettingsRow label="No projects yet" description="Add a project to Bridge first." />}
    {free.length > 0 && projects.length > 0 && <SettingsRow
      label="Add a channel"
      description="Choose a channel the bot is in, then the project it can read."
      control={<>
        <Select label="Channel" value={channel} options={free.map(item => ({ value: item.id, label: `#${item.name}` }))} placeholder="Channel" disabled={busy} onChange={setChannel} />
        <Select label="Project" value="" options={options} placeholder="Project" disabled={busy || !channel} onChange={projectId => void onSet(channel, projectId).then(done => { if (done) setChannel(""); })} />
      </>}
    />}
  </SettingsGroup>;
}

function PeopleGroup({ status, owner, directory, busy, onSet, onKey }: {
  status: SlackStatus;
  owner: string;
  directory?: SlackDirectory;
  busy: boolean;
  onSet: (personId: string, allowed: boolean) => Promise<boolean>;
  onKey: (key?: string) => Promise<boolean>;
}) {
  const [key, setKey] = useState("");
  const people = status.people ?? [];
  const free = (directory?.people ?? []).filter(candidate => !people.some(person => person.id === candidate.id));
  return <SettingsGroup anchor="slack-people" label="People" note={`Only ${owner} can approve work`}>
    {people.map(person => <SettingsRow
      key={person.id}
      lead={<UserRound size={16} strokeWidth={1.7} aria-hidden="true" />}
      label={person.name}
      description={status.teamKey ? "Can ask questions and request plans" : "Waiting for a Claude API key"}
      control={<TextButton ariaLabel={`Remove ${person.name}`} disabled={busy} onClick={() => void onSet(person.id, false)}>Remove</TextButton>}
    />)}
    {free.length > 0 && <SettingsRow
      label="Add a teammate"
      description="They can ask about the projects of your channels. Everyone else gets a short refusal."
      control={<Select label="Teammate" value="" options={free.map(person => ({ value: person.id, label: person.name }))} placeholder="Person" disabled={busy} onChange={personId => void onSet(personId, true)} />}
    />}
    {status.teamKey
      ? <SettingsRow anchor="slack-key" label="Claude API key" description="Saved in your macOS Keychain. Teammates' questions are billed to it." control={<TextButton tone="destructive" disabled={busy} onClick={() => void onKey()}>Forget key</TextButton>} />
      : <SettingsBlockRow anchor="slack-key" label="Claude API key for teammates" description="Your own Claude plan covers only you, so their questions need an API key. Yours do not.">
        <form className="flex items-end gap-2" onSubmit={event => { event.preventDefault(); if (key.trim()) void onKey(key.trim()).then(done => { if (done) setKey(""); }); }}>
          <LabelledField label="API key" type="password" placeholder="sk-ant-api…" value={key} onChange={setKey} disabled={busy} mono />
          <Button type="submit" variant="secondary" disabled={busy || !key.trim()}>Save key</Button>
        </form>
      </SettingsBlockRow>}
  </SettingsGroup>;
}
