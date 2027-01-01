// What Bridge Cloud holds for the signed-in person: which collections sync,
// which Macs are signed in, and the way to delete it all. Rendered by the
// Account page only while sync is available. Deleting cloud data never
// changes this Mac.
import { useCallback, useEffect, useRef, useState } from "react";
import { bridgeApi } from "../../api";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SkeletonRows } from "@/components/ui/skeleton";
import { friendlyError } from "../../errors";
import type { CloudOwner, CloudOwners, SyncDevice, SyncDevices, SyncManagedNotice, SyncStatus, SyncTelemetry } from "../../protocol/generated/protocol";
import { relativeTime } from "../workflows/format";
import { GhostButton, SettingsGroup, SettingsRow, StatusPill, Switch, TextButton } from "./kit";

export type AccountSyncApi = Pick<typeof bridgeApi, "syncStatus" | "setSyncCollection" | "acknowledgeManagedNotice" | "acknowledgeTelemetryNotice" | "listSyncDevices" | "revokeSyncDevice" | "deleteCloudData" | "listCloudOwners" | "leaveCloudOwner" | "onSyncChanged" | "onAccountChanged">;

function markPending(setter: React.Dispatch<React.SetStateAction<Set<string>>>, key: string, active: boolean) {
  setter(current => {
    const next = new Set(current);
    if (active) next.add(key); else next.delete(key);
    return next;
  });
}

const COLLECTION_COPY: Record<string, { label: string; description: string }> = {
  memory: { label: "About me memory", description: "Approved memories about you and your preferences. Proposals waiting for review stay on this Mac." },
  notes: { label: "Notes", description: "Your pages and images, and your teams' pages. The project and chats a page is linked to stay on this Mac." },
  settings: { label: "Settings", description: "Appearance and chat defaults. Provider logins and tokens stay on this Mac." },
  taste_rule: { label: "Taste rules", description: "The rules Bridge learned from your reviews. The findings behind them stay on this Mac." },
  workflow: { label: "Workflows", description: "Workflow definitions and triggers. Runs, outputs, and workflows tied to a local project or path stay on this Mac." },
};

const PLATFORM_LABEL: Record<string, string> = { macos: "macOS", windows: "Windows", linux: "Linux", web: "Browser" };

const ROLE_LABEL: Record<string, string> = {
  org_owner: "Owner",
  org_admin: "Admin",
  team_admin: "Team admin",
  member: "Member",
};

const CONFIRM_WORD = "delete";

function ownerDescription(owner: CloudOwner, all: CloudOwner[]): string {
  const role = ROLE_LABEL[owner.role] ?? owner.role;
  if (owner.kind === "org") return `Organization · ${role}`;
  const parent = owner.parentOwnerId ? all.find(candidate => candidate.id === owner.parentOwnerId) : undefined;
  const scope = parent ? `Team in ${parent.name}` : "Team";
  return `${scope} · ${role}`;
}

/** What a company that manages the account can and cannot do, in plain words. */
function ManagedNotice({ notice, busy, failure, onAcknowledge }: {
  notice: SyncManagedNotice;
  busy: boolean;
  failure?: string;
  onAcknowledge: () => void;
}) {
  const name = notice.organizationName;
  if (notice.acknowledged) {
    return <SettingsGroup label="Managed account">
      <SettingsRow label={`Managed by ${name}`} description={`${name} manages this account's cloud copy. It cannot see your own records.`} />
    </SettingsGroup>;
  }
  return <SettingsGroup label="Managed account" note="Sync is paused until you read this.">
    <div role="region" aria-label={`${name} manages this account`} className="flex flex-col gap-3 px-3 py-3">
      <p className="text-ui font-medium text-foreground">{name} now manages this account</p>
      <ul className="flex list-disc flex-col gap-1.5 pl-5 text-meta text-muted-foreground">
        <li>{name} manages the cloud copy of this Bridge account.</li>
        <li>{name} can see its teams, its organization rules, and who belongs to them. It cannot see your own memories, settings, taste rules, or workflows.</li>
        <li>If you leave {name}, Bridge Cloud deletes its copy of your own records. This Mac keeps what it has.</li>
      </ul>
      {failure && <p role="alert" className="text-meta text-destructive">{failure}</p>}
      <div><Button loading={busy} onClick={onAcknowledge}>Got it</Button></div>
    </div>
  </SettingsGroup>;
}

/** What each telemetry level adds, from Usage (1) to Transcripts (4). */
export const TELEMETRY_LEVELS: { name: string; records: string }[] = [
  { name: "Usage", records: "Sessions, turns, tokens, cost, models, harness, plan limit readings, active minutes and repository names." },
  { name: "Activity", records: "The names of the tools, MCP servers, skills and subagents your agents use, with outcome and duration, your approvals, linked PRs, and why a turn failed (sign-in, plan limit, provider error), never the error's text." },
  { name: "Prompts", records: "The text of your own prompts, with secrets stripped on this Mac first." },
  { name: "Transcripts", records: "Agent replies and tool input and output, with secrets stripped on this Mac first and size capped." },
];

/** One line: who records what, and where. */
export function telemetryLine(telemetry: SyncTelemetry): string {
  const name = telemetry.organizationName;
  if (telemetry.level <= 0) return `${name} does not record your agent work.`;
  const names = TELEMETRY_LEVELS.slice(0, telemetry.level).map(level => level.name);
  const repositories = telemetry.repositories;
  if (repositories == null || telemetry.level < 2) return `${name} records: ${names.join(", ")}`;
  if (repositories.length === 0) return `${name} records: Usage`;
  return `${name} records: Usage everywhere; ${names.slice(1).join(", ")} in ${repositories.join(", ")}`;
}

/** What the company that manages the account records of its agent work. Read only. */
function AgentTelemetry({ telemetry, busy, failure, onAcknowledge }: {
  telemetry: SyncTelemetry;
  busy: boolean;
  failure?: string;
  onAcknowledge: () => void;
}) {
  const [open, setOpen] = useState(false);
  const name = telemetry.organizationName;
  const recorded = TELEMETRY_LEVELS.slice(0, Math.max(0, telemetry.level));
  const list = (label: string) => <ul aria-label={label} className="flex list-disc flex-col gap-1.5 pl-5 text-meta text-muted-foreground">
    {recorded.map(level => <li key={level.name}><span className="text-foreground">{level.name}:</span> {level.records}</li>)}
  </ul>;
  return <SettingsGroup label="Agent telemetry" note={`Set by ${name}.`}>
    {telemetry.noticePending && <div role="region" aria-label={`${name} now records more of your agent work`} className="flex flex-col gap-3 px-3 py-3">
      <p className="text-ui font-medium text-foreground">{name} now records more of your agent work</p>
      {list("Now recorded")}
      {failure && <p role="alert" className="text-meta text-destructive">{failure}</p>}
      <div><Button loading={busy} onClick={onAcknowledge}>Got it</Button></div>
    </div>}
    <SettingsRow
      label="What your organization records"
      description={telemetryLine(telemetry)}
      control={recorded.length > 0 && !telemetry.noticePending
        ? <TextButton onClick={() => setOpen(current => !current)}>{open ? "Hide" : "See what is recorded"}</TextButton>
        : undefined}
    />
    {open && !telemetry.noticePending && recorded.length > 0 && <div className="px-3 py-3">{list("What is recorded")}</div>}
  </SettingsGroup>;
}

function seen(iso: string | null | undefined): string {
  const ago = relativeTime(iso, Date.now());
  return ago ? `Last seen ${ago}` : "Never seen";
}

/** Rows besides this Mac shown before "Show all". */
const DEVICE_ROWS = 4;

interface DeviceGroup { key: string; name: string; platform: string; current: boolean; lastSeenAt?: string | null; ids: string[] }

/**
 * One row per name and platform. The web console signs in again in every
 * browser tab, and each Bridge data folder on a Mac signs in by itself, so a
 * row per sign-in repeats the same name. This Mac always has its own row. The
 * list arrives newest first, so a group's first sign-in is its latest.
 */
export function deviceGroups(devices: SyncDevice[]): DeviceGroup[] {
  const groups = new Map<string, DeviceGroup>();
  for (const device of devices) {
    const key = device.current ? device.id : JSON.stringify([device.name, device.platform]);
    const group = groups.get(key);
    if (group) group.ids.push(device.id);
    else groups.set(key, { key, name: device.name, platform: device.platform, current: device.current, lastSeenAt: device.lastSeenAt, ids: [device.id] });
  }
  return [...groups.values()];
}

function synced(iso: string | null | undefined): string {
  const ago = relativeTime(iso, Date.now());
  return ago ? `Synced ${ago}` : "Never synced";
}

export function AccountSync({ api = bridgeApi }: { api?: AccountSyncApi }) {
  const [status, setStatus] = useState<SyncStatus>();
  const [devices, setDevices] = useState<SyncDevices>();
  const [allDevices, setAllDevices] = useState(false);
  const [devicesShown, setDevicesShown] = useState(false);
  const [devicesLoading, setDevicesLoading] = useState(false);
  const [devicesFailure, setDevicesFailure] = useState<string>();
  const [owners, setOwners] = useState<CloudOwners>();
  const [ownersShown, setOwnersShown] = useState(false);
  const [ownersLoading, setOwnersLoading] = useState(false);
  const [ownersFailure, setOwnersFailure] = useState<string>();
  const [leavingOwner, setLeavingOwner] = useState<CloudOwner>();
  const [leaving, setLeaving] = useState(false);
  const [leaveFailure, setLeaveFailure] = useState<string>();
  const [failure, setFailure] = useState<string>();
  const [readFailure, setReadFailure] = useState<string>();
  const [retryingStatus, setRetryingStatus] = useState(false);
  const [pendingCollections, setPendingCollections] = useState<Set<string>>(() => new Set());
  const [pendingDevices, setPendingDevices] = useState<Set<string>>(() => new Set());
  const [notice, setNotice] = useState<string>();
  const [confirming, setConfirming] = useState(false);
  const [typed, setTyped] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [deleteFailure, setDeleteFailure] = useState<string>();
  const [acknowledging, setAcknowledging] = useState(false);
  const [acknowledgeFailure, setAcknowledgeFailure] = useState<string>();
  const [acknowledgingTelemetry, setAcknowledgingTelemetry] = useState(false);
  const [telemetryFailure, setTelemetryFailure] = useState<string>();
  const alive = useRef(true);

  // Status, devices, and owners each have a ticket, taken when an operation
  // starts: an answer is kept only if nothing newer of the same kind started
  // since.
  const statusTicket = useRef(0);
  const devicesTicket = useRef(0);
  const ownersTicket = useRef(0);
  // Devices and owners contact Bridge Cloud (and register this Mac if unseen),
  // so they stay unread while every collection is off until the person asks.
  const devicesRequested = useRef(false);
  const shouldReadDevices = useRef(false);
  const ownersRequested = useRef(false);
  const shouldReadOwners = useRef(false);

  const readDevices = useCallback(() => {
    const mine = ++devicesTicket.current;
    const current = () => alive.current && mine === devicesTicket.current;
    setDevicesLoading(true);
    api.listSyncDevices().then(
      next => { if (current()) { setDevices(next); setDevicesFailure(undefined); setDevicesLoading(false); } },
      error => { if (current()) { setDevicesFailure(friendlyError(error, "Couldn't read your devices.")); setDevicesLoading(false); } },
    );
  }, [api]);

  const readOwners = useCallback(() => {
    const mine = ++ownersTicket.current;
    const current = () => alive.current && mine === ownersTicket.current;
    setOwnersLoading(true);
    api.listCloudOwners().then(
      next => { if (current()) { setOwners(next); setOwnersFailure(undefined); setOwnersLoading(false); } },
      error => { if (current()) { setOwnersFailure(friendlyError(error, "Couldn't read your organizations and teams.")); setOwnersLoading(false); } },
    );
  }, [api]);

  const readStatus = useCallback((alsoReadRemote = true) => {
    const mine = ++statusTicket.current;
    const current = () => alive.current && mine === statusTicket.current;
    api.syncStatus().then(
      next => {
        if (!current()) return;
        setStatus(next);
        setReadFailure(undefined);
        setRetryingStatus(false);
        const anyOn = next.collections.some(item => item.enabled);
        const wantDevices = next.available && (anyOn || devicesRequested.current);
        const wantOwners = next.available && (anyOn || ownersRequested.current);
        shouldReadDevices.current = wantDevices;
        shouldReadOwners.current = wantOwners;
        if (alsoReadRemote && wantDevices) readDevices();
        if (alsoReadRemote && wantOwners) readOwners();
      },
      error => {
        if (!current()) return;
        setReadFailure(friendlyError(error, "Couldn't read your sync status."));
        setRetryingStatus(false);
      },
    );
  }, [api, readDevices, readOwners]);

  const read = useCallback(() => { readStatus(true); }, [readStatus]);

  useEffect(() => {
    alive.current = true;
    const offs: (() => void)[] = [];
    // Read once the hints are wired, so a change between the two is not missed.
    const listen = (subscribe: (handler: () => void) => Promise<() => void>) => subscribe(read).then(
      unlisten => { if (alive.current) offs.push(unlisten); else unlisten(); },
      () => undefined,
    );
    void Promise.all([listen(api.onSyncChanged), listen(api.onAccountChanged)]).finally(() => { if (alive.current) read(); });
    return () => { alive.current = false; offs.forEach(off => off()); };
  }, [api, read]);

  function retryStatus() {
    setRetryingStatus(true);
    readStatus(true);
  }

  function showDevices() {
    devicesRequested.current = true;
    shouldReadDevices.current = true;
    setDevicesShown(true);
    setDevicesFailure(undefined);
    readDevices();
  }

  function showOwners() {
    ownersRequested.current = true;
    shouldReadOwners.current = true;
    setOwnersShown(true);
    setOwnersFailure(undefined);
    readOwners();
  }

  async function toggle(collection: string, enabled: boolean) {
    const mine = ++statusTicket.current;
    markPending(setPendingCollections, collection, true);
    setFailure(undefined);
    try {
      const next = await api.setSyncCollection(collection, enabled);
      if (alive.current && mine === statusTicket.current) {
        setStatus(next);
        const anyOn = next.collections.some(item => item.enabled);
        const wantDevices = next.available && (anyOn || devicesRequested.current);
        const wantOwners = next.available && (anyOn || ownersRequested.current);
        const wasWantingDevices = shouldReadDevices.current;
        const wasWantingOwners = shouldReadOwners.current;
        shouldReadDevices.current = wantDevices;
        shouldReadOwners.current = wantOwners;
        if (wantDevices && !wasWantingDevices) readDevices();
        if (wantOwners && !wasWantingOwners) readOwners();
      }
    } catch (error) {
      if (alive.current) { setFailure(friendlyError(error, "Couldn't change sync.")); readStatus(false); }
    } finally {
      if (alive.current) markPending(setPendingCollections, collection, false);
    }
  }

  async function remove({ key, ids }: DeviceGroup) {
    const mine = ++devicesTicket.current;
    markPending(setPendingDevices, key, true);
    setDevicesFailure(undefined);
    try {
      let next: SyncDevices | undefined;
      for (const id of ids) next = await api.revokeSyncDevice(id);
      if (next && alive.current && mine === devicesTicket.current) setDevices(next);
    } catch (error) {
      if (alive.current) { setDevicesFailure(friendlyError(error, "Couldn't remove that device.")); readDevices(); }
    } finally {
      if (alive.current) markPending(setPendingDevices, key, false);
    }
  }

  async function confirmLeaveOwner() {
    if (!leavingOwner) return;
    const mine = ++ownersTicket.current;
    const target = leavingOwner;
    setLeaving(true);
    setLeaveFailure(undefined);
    try {
      const next = await api.leaveCloudOwner(target.id);
      if (!alive.current) return;
      if (mine === ownersTicket.current) {
        setOwners(next);
        setOwnersFailure(undefined);
      }
      setLeavingOwner(undefined);
      setNotice(`Left ${target.name}. Shared rules from ${target.name} were removed from this Mac.`);
    } catch (error) {
      if (alive.current) {
        setLeaveFailure(friendlyError(error, `Couldn't leave ${target.name}.`));
      }
    } finally {
      if (alive.current) setLeaving(false);
    }
  }

  async function acknowledgeManaged() {
    const mine = ++statusTicket.current;
    setAcknowledging(true);
    setAcknowledgeFailure(undefined);
    try {
      const next = await api.acknowledgeManagedNotice();
      if (alive.current && mine === statusTicket.current) setStatus(next);
    } catch (error) {
      if (alive.current) { setAcknowledgeFailure(friendlyError(error, "Couldn't save that you read this. Try again.")); readStatus(false); }
    } finally {
      if (alive.current) setAcknowledging(false);
    }
  }

  async function acknowledgeTelemetry() {
    const mine = ++statusTicket.current;
    setAcknowledgingTelemetry(true);
    setTelemetryFailure(undefined);
    try {
      const next = await api.acknowledgeTelemetryNotice();
      if (alive.current && mine === statusTicket.current) setStatus(next);
    } catch (error) {
      if (alive.current) { setTelemetryFailure(friendlyError(error, "Couldn't save that you read this. Try again.")); readStatus(false); }
    } finally {
      if (alive.current) setAcknowledgingTelemetry(false);
    }
  }

  function closeLeaveDialog() {
    setLeavingOwner(undefined);
    setLeaveFailure(undefined);
  }

  async function deleteData() {
    const mine = ++statusTicket.current;
    setDeleting(true);
    setDeleteFailure(undefined);
    try {
      const next = await api.deleteCloudData();
      if (!alive.current) return;
      if (mine === statusTicket.current) {
        setStatus(next);
        setFailure(undefined);
        const anyOn = next.collections.some(item => item.enabled);
        shouldReadDevices.current = next.available && (anyOn || devicesRequested.current);
        shouldReadOwners.current = next.available && (anyOn || ownersRequested.current);
      }
      setNotice("Your cloud data was deleted. This Mac was not changed.");
      setConfirming(false);
      setTyped("");
    } catch (error) {
      if (alive.current) { setDeleteFailure(friendlyError(error, "Couldn't delete your cloud data.")); readStatus(false); }
    } finally {
      if (alive.current) setDeleting(false);
    }
  }

  function closeDialog() {
    setConfirming(false);
    setTyped("");
    setDeleteFailure(undefined);
  }

  if (!status) {
    if (!readFailure) return null;
    return <SettingsGroup anchor="account-sync" label="Sync">
      <SettingsRow
        label="Sync status unavailable"
        description={<span role="alert" className="text-destructive">{readFailure}</span>}
        control={<GhostButton busy={retryingStatus} disabled={retryingStatus} onClick={retryStatus}>Retry</GhostButton>}
      />
    </SettingsGroup>;
  }
  if (!status.available) return null;

  const problem = failure ?? readFailure ?? status.lastError ?? undefined;
  const confirmed = typed.trim() === CONFIRM_WORD;
  const anyEnabled = status.collections.some(item => item.enabled);
  const showingDevices = anyEnabled || devicesShown || Boolean(devices || devicesFailure);
  const groups = deviceGroups(devices?.devices ?? []);
  const foldAt = DEVICE_ROWS + groups.filter(group => group.current).length;
  const showingOwners = anyEnabled || ownersShown || Boolean(owners || ownersFailure);

  return <>
    {status.managed && <ManagedNotice notice={status.managed} busy={acknowledging} failure={acknowledgeFailure} onAcknowledge={() => void acknowledgeManaged()} />}
    {status.telemetry && <AgentTelemetry telemetry={status.telemetry} busy={acknowledgingTelemetry} failure={telemetryFailure} onAcknowledge={() => void acknowledgeTelemetry()} />}

    <SettingsGroup anchor="account-sync" label="Sync" note="Optional. Each collection is off until you turn it on.">
      {status.collections.map(item => {
        const copy = COLLECTION_COPY[item.collection];
        const detail = [item.enabled ? synced(item.lastSyncedAt) : undefined, item.pending > 0 ? `${item.pending} waiting to sync` : undefined].filter(Boolean).join(". ");
        return <SettingsRow
          key={item.collection}
          label={copy?.label ?? item.collection}
          description={<>
            {copy?.description}
            {detail && <span className="block">{detail}</span>}
            {item.policyReason && <span className="block">{item.policyReason}</span>}
            {item.lastError && <span role="alert" className="block text-destructive">{item.lastError}</span>}
          </>}
          control={<Switch
            checked={item.enabled && !item.policyReason}
            disabled={Boolean(item.policyReason) || pendingCollections.has(item.collection)}
            onChange={next => void toggle(item.collection, next)}
            label={`Sync ${copy?.label.toLowerCase() ?? item.collection}`}
          />}
        />;
      })}
      {problem && <p role="alert" className="px-3 py-2 text-meta text-destructive">{problem}</p>}
      {notice && <p role="status" className="px-3 py-2 text-meta text-muted-foreground">{notice}</p>}
    </SettingsGroup>

    <SettingsGroup anchor="account-organizations" label="Organizations & teams" note="Organizations and teams you belong to in Bridge Cloud.">
      {!showingOwners && <SettingsRow
        label="Shared spaces"
        description="Bridge does not contact Bridge Cloud while every collection is off."
        control={<GhostButton onClick={showOwners}>Show organizations</GhostButton>}
      />}
      {showingOwners && !owners && !ownersFailure && <SkeletonRows label="Loading your organizations and teams" rows={2} trailing framed={false} />}
      {showingOwners && !owners && ownersFailure && <SettingsRow
        label="Organizations unavailable"
        description={<span role="alert" className="text-destructive">{ownersFailure}</span>}
        control={<GhostButton busy={ownersLoading} disabled={ownersLoading} onClick={showOwners}>Retry</GhostButton>}
      />}
      {owners && owners.owners.length === 0 && <SettingsRow
        label="No organizations or teams"
        description="Accept an invitation or join a team to receive shared rules here."
      />}
      {owners?.owners.map(owner => <SettingsRow
        key={owner.id}
        label={owner.name}
        description={ownerDescription(owner, owners.owners)}
        control={<TextButton
          tone="destructive"
          disabled={leaving && leavingOwner?.id === owner.id}
          ariaLabel={`Leave ${owner.name}`}
          onClick={() => { setNotice(undefined); setLeaveFailure(undefined); setLeavingOwner(owner); }}
        >Leave</TextButton>}
      />)}
      {owners && ownersFailure && <p role="alert" className="px-3 py-2 text-meta text-destructive">{ownersFailure}</p>}
    </SettingsGroup>

    <SettingsGroup anchor="account-devices" label="Devices" note="The Macs and browsers signed in to your Bridge account.">
      {!showingDevices && <SettingsRow
        label="Signed-in devices"
        description="Bridge does not contact Bridge Cloud while every collection is off."
        control={<GhostButton onClick={showDevices}>Show devices</GhostButton>}
      />}
      {showingDevices && !devices && !devicesFailure && <SkeletonRows label="Loading your devices" rows={2} trailing framed={false} />}
      {showingDevices && !devices && devicesFailure && <SettingsRow
        label="Devices unavailable"
        description={<span role="alert" className="text-destructive">{devicesFailure}</span>}
        control={<GhostButton busy={devicesLoading} disabled={devicesLoading} onClick={showDevices}>Retry</GhostButton>}
      />}
      {(allDevices ? groups : groups.slice(0, foldAt)).map(group => {
        const many = group.ids.length > 1;
        const busy = pendingDevices.has(group.key);
        return <SettingsRow
          key={group.key}
          label={group.name}
          description={[PLATFORM_LABEL[group.platform] ?? group.platform, many ? `${group.ids.length} sign-ins` : undefined, seen(group.lastSeenAt)].filter(Boolean).join(" · ")}
          control={group.current
            ? <StatusPill>This Mac</StatusPill>
            : <TextButton tone="destructive" busy={busy} disabled={busy} ariaLabel={many ? `Remove all ${group.ids.length} ${group.name} sign-ins` : `Remove ${group.name}`} onClick={() => void remove(group)}>{many ? "Remove all" : "Remove"}</TextButton>}
        />;
      })}
      {groups.length > foldAt && <div className="py-2">
        <Button variant="ghost" aria-expanded={allDevices} onClick={() => setAllDevices(value => !value)}>{allDevices ? "Show fewer" : `Show all ${groups.length}`}</Button>
      </div>}
      {devices && devicesFailure && <p role="alert" className="px-3 py-2 text-meta text-destructive">{devicesFailure}</p>}
    </SettingsGroup>

    <SettingsGroup anchor="account-delete-cloud-data" label="Delete my cloud data">
      <SettingsRow
        label="Cloud data"
        description="Erases what Bridge Cloud holds and turns sync off. This Mac is unchanged."
        control={<Button variant="destructive-ghost" onClick={() => { setNotice(undefined); setConfirming(true); }}>Delete cloud data</Button>}
      />
    </SettingsGroup>

    <Dialog open={Boolean(leavingOwner)} onOpenChange={open => { if (!open && !leaving) closeLeaveDialog(); }}>
      <DialogContent aria-label={leavingOwner ? `Leave ${leavingOwner.name}` : "Leave organization or team"} className="max-w-md" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>Leave {leavingOwner?.name}?</DialogTitle>
          <DialogDescription>
            {leavingOwner?.kind === "org"
              ? "You will leave this organization and all of its teams. Shared rules from this organization will be removed from this Mac. Your personal rules and chats are unchanged."
              : "Shared rules from this team will be removed from this Mac. Your personal rules and chats are unchanged."}
          </DialogDescription>
        </DialogHeader>
        {leaveFailure && <p role="alert" className="px-6 text-meta text-destructive">{leaveFailure}</p>}
        <DialogFooter variant="bare" className="items-center">
          <Button variant="ghost" disabled={leaving} onClick={closeLeaveDialog}>Cancel</Button>
          <Button variant="destructive" loading={leaving} onClick={() => void confirmLeaveOwner()}>Leave {leavingOwner?.kind === "org" ? "organization" : "team"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <Dialog open={confirming} onOpenChange={open => { if (!open && !deleting) closeDialog(); }}>
      <DialogContent aria-label="Delete my cloud data" className="max-w-md" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>Delete your cloud data?</DialogTitle>
          <DialogDescription>Bridge Cloud erases your synced data, and every collection turns off. This Mac keeps everything it has. Turn sync off on your other Macs first, or they will upload their copies again.</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-2 px-6 pb-2">
          <Label htmlFor="delete-cloud-data-word">Type {CONFIRM_WORD} to confirm</Label>
          <Input id="delete-cloud-data-word" size="sm" value={typed} disabled={deleting} autoComplete="off" spellCheck={false} onChange={event => setTyped(event.target.value)} />
          {deleteFailure && <p role="alert" className="text-meta text-destructive">{deleteFailure}</p>}
        </div>
        <DialogFooter variant="bare" className="items-center">
          <Button variant="ghost" disabled={deleting} onClick={closeDialog}>Cancel</Button>
          <Button variant="destructive" loading={deleting} disabled={!confirmed} onClick={() => void deleteData()}>Delete permanently</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>;
}
