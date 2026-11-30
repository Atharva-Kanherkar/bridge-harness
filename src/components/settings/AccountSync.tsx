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
import type { SyncDevices, SyncStatus } from "../../protocol/generated/protocol";
import { relativeTime } from "../workflows/format";
import { SettingsGroup, SettingsRow, StatusPill, Switch, TextButton } from "./kit";

export type AccountSyncApi = Pick<typeof bridgeApi, "syncStatus" | "setSyncCollection" | "listSyncDevices" | "revokeSyncDevice" | "deleteCloudData" | "onSyncChanged" | "onAccountChanged">;

const COLLECTION_COPY: Record<string, { label: string; description: string }> = {
  settings: { label: "Settings", description: "Appearance and chat defaults. Provider logins and tokens stay on this Mac." },
  taste_rule: { label: "Taste rules", description: "The rules Bridge learned from your reviews. The findings behind them stay on this Mac." },
};

const PLATFORM_LABEL: Record<string, string> = { macos: "macOS", windows: "Windows", linux: "Linux" };

const CONFIRM_WORD = "delete";

function seen(iso: string | null | undefined): string {
  const ago = relativeTime(iso, Date.now());
  return ago ? `Last seen ${ago}` : "Never seen";
}

function synced(iso: string | null | undefined): string {
  const ago = relativeTime(iso, Date.now());
  return ago ? `Synced ${ago}` : "Never synced";
}

export function AccountSync({ api = bridgeApi }: { api?: AccountSyncApi }) {
  const [status, setStatus] = useState<SyncStatus>();
  const [devices, setDevices] = useState<SyncDevices>();
  const [devicesFailure, setDevicesFailure] = useState<string>();
  const [failure, setFailure] = useState<string>();
  const [readFailure, setReadFailure] = useState<string>();
  const [pending, setPending] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [confirming, setConfirming] = useState(false);
  const [typed, setTyped] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [deleteFailure, setDeleteFailure] = useState<string>();
  const alive = useRef(true);

  // Status and devices each have a ticket, taken when an operation starts:
  // an answer is kept only if nothing newer of the same kind started since.
  // A status answer never supersedes a devices read, nor the reverse.
  const statusTicket = useRef(0);
  const devicesTicket = useRef(0);
  const readStatus = useCallback(() => {
    const mine = ++statusTicket.current;
    const current = () => alive.current && mine === statusTicket.current;
    api.syncStatus().then(
      next => { if (current()) { setStatus(next); setReadFailure(undefined); } },
      error => { if (current()) setReadFailure(friendlyError(error, "Couldn't read your sync status.")); },
    );
  }, [api]);
  const readDevices = useCallback(() => {
    const mine = ++devicesTicket.current;
    const current = () => alive.current && mine === devicesTicket.current;
    api.listSyncDevices().then(
      next => { if (current()) { setDevices(next); setDevicesFailure(undefined); } },
      error => { if (current()) setDevicesFailure(friendlyError(error, "Couldn't read your devices.")); },
    );
  }, [api]);
  const read = useCallback(() => { readStatus(); readDevices(); }, [readStatus, readDevices]);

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

  async function toggle(collection: string, enabled: boolean) {
    const mine = ++statusTicket.current;
    setPending(collection);
    setFailure(undefined);
    try {
      const next = await api.setSyncCollection(collection, enabled);
      if (alive.current && mine === statusTicket.current) setStatus(next);
    } catch (error) {
      if (alive.current) { setFailure(friendlyError(error, "Couldn't change sync.")); readStatus(); }
    } finally {
      if (alive.current) setPending(undefined);
    }
  }

  async function remove(deviceId: string) {
    const mine = ++devicesTicket.current;
    setPending(deviceId);
    setDevicesFailure(undefined);
    try {
      const next = await api.revokeSyncDevice(deviceId);
      if (alive.current && mine === devicesTicket.current) setDevices(next);
    } catch (error) {
      if (alive.current) { setDevicesFailure(friendlyError(error, "Couldn't remove that device.")); readDevices(); }
    } finally {
      if (alive.current) setPending(undefined);
    }
  }

  async function deleteData() {
    const mine = ++statusTicket.current;
    setDeleting(true);
    setDeleteFailure(undefined);
    try {
      const next = await api.deleteCloudData();
      if (!alive.current) return;
      if (mine === statusTicket.current) { setStatus(next); setFailure(undefined); }
      setNotice("Your cloud data was deleted. This Mac was not changed.");
      setConfirming(false);
      setTyped("");
    } catch (error) {
      if (alive.current) { setDeleteFailure(friendlyError(error, "Couldn't delete your cloud data.")); readStatus(); }
    } finally {
      if (alive.current) setDeleting(false);
    }
  }

  function closeDialog() {
    setConfirming(false);
    setTyped("");
    setDeleteFailure(undefined);
  }

  if (!status && !readFailure) {
    return <SettingsGroup anchor="account-sync" label="Sync">
      <SkeletonRows label="Loading your sync settings" rows={2} trailing framed={false} />
    </SettingsGroup>;
  }
  if (!status?.available) return null;

  const problem = failure ?? readFailure ?? status.lastError ?? undefined;
  const confirmed = typed.trim() === CONFIRM_WORD;

  return <>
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
            {item.lastError && <span role="alert" className="block text-destructive">{item.lastError}</span>}
          </>}
          control={<Switch
            checked={item.enabled}
            disabled={pending === item.collection}
            onChange={next => void toggle(item.collection, next)}
            label={`Sync ${copy?.label.toLowerCase() ?? item.collection}`}
          />}
        />;
      })}
      {problem && <p role="alert" className="px-3 py-2 text-caption text-destructive">{problem}</p>}
      {notice && <p role="status" className="px-3 py-2 text-caption text-muted-foreground">{notice}</p>}
    </SettingsGroup>

    {(devices || devicesFailure) && <SettingsGroup anchor="account-devices" label="Devices" note="The Macs signed in to your Bridge account.">
      {devices?.devices.map(device => <SettingsRow
        key={device.id}
        label={device.name}
        description={`${PLATFORM_LABEL[device.platform] ?? device.platform}. ${seen(device.lastSeenAt)}`}
        control={device.current
          ? <StatusPill>This Mac</StatusPill>
          : <TextButton tone="destructive" busy={pending === device.id} disabled={pending === device.id} ariaLabel={`Remove ${device.name}`} onClick={() => void remove(device.id)}>Remove</TextButton>}
      />)}
      {devicesFailure && <p role="alert" className="px-3 py-2 text-caption text-destructive">{devicesFailure}</p>}
    </SettingsGroup>}

    <SettingsGroup anchor="account-delete-cloud-data" label="Delete my cloud data">
      <SettingsRow
        label="Cloud data"
        description="Erases what Bridge Cloud holds and turns sync off. This Mac is unchanged."
        control={<Button size="xs" variant="destructive-outline" onClick={() => { setNotice(undefined); setConfirming(true); }}>Delete cloud data</Button>}
      />
    </SettingsGroup>

    <Dialog open={confirming} onOpenChange={open => { if (!open && !deleting) closeDialog(); }}>
      <DialogContent aria-label="Delete my cloud data" className="max-w-md" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>Delete your cloud data?</DialogTitle>
          <DialogDescription>Bridge Cloud erases your synced settings and taste rules, and every collection turns off. This Mac keeps everything it has. Turn sync off on your other Macs first, or they will upload their copies again.</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-2 px-6 pb-2">
          <Label htmlFor="delete-cloud-data-word">Type {CONFIRM_WORD} to confirm</Label>
          <Input id="delete-cloud-data-word" size="sm" value={typed} disabled={deleting} autoComplete="off" spellCheck={false} onChange={event => setTyped(event.target.value)} />
          {deleteFailure && <p role="alert" className="text-caption text-destructive">{deleteFailure}</p>}
        </div>
        <DialogFooter variant="bare" className="items-center">
          <Button variant="ghost" disabled={deleting} onClick={closeDialog}>Cancel</Button>
          <Button variant="destructive" loading={deleting} disabled={!confirmed} onClick={() => void deleteData()}>Delete permanently</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>;
}
