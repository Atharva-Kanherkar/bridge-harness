// Settings > iPhone > Control from your phone: let the Bridge phone app reach
// this Mac directly on the local network, end-to-end encrypted, pair it from
// a QR code, and rename or remove the phones that paired. Off until the
// person turns it on. The pairing link is a password for ten minutes, so it
// is shown as a QR code and never stored.
import { useCallback, useEffect, useRef, useState } from "react";
import { Smartphone } from "lucide-react";
import { bridgeApi } from "../../api";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { SkeletonDot, SkeletonRows } from "@/components/ui/skeleton";
import { friendlyError } from "../../errors";
import type { PhoneDevice, PhoneLinkStatus, PhoneOffer } from "../../protocol/generated/protocol";
import { relativeTime } from "../workflows/format";
import { GhostButton, PrimaryButton, SettingsBlockRow, SettingsGroup, SettingsRow, StatusPill, Switch, TextButton } from "./kit";
import { countdown, QrCode } from "./pairingCode";

export type PhoneLinkApi = Pick<typeof bridgeApi, "phoneLinkStatus" | "savePhoneLinkSettings" | "createPhoneOffer" | "cancelPhoneOffer" | "renamePhoneDevice" | "revokePhoneDevice" | "resetPhoneLink">;

/** How often the status is read again while a pairing code is on screen. */
export const PHONE_PAIRING_POLL_MS = 3_000;
/** How often the status is read while the link is on, so "connected" stays true. */
export const PHONE_STATUS_POLL_MS = 15_000;
/**
 * Right after the switch turns on, the listener binds a moment after the save
 * answers. Read this often, for at most `PHONE_BIND_WAIT_MS`, until it is
 * listening or says why not, so Pair shows up without the 15 s wait.
 */
export const PHONE_BIND_POLL_MS = 250;
export const PHONE_BIND_WAIT_MS = 5_000;

/** The pill says "Connected"; the line says when it was last seen otherwise. */
function describe(device: PhoneDevice, now: number): string {
  // `now` can predate a phone that just paired; never show its time as future.
  const at = (time: string) => (now - Date.parse(time) < 60_000 ? "just now" : relativeTime(time, now) ?? "recently");
  const seen = !device.connected && device.lastSeenAt ? `Last seen ${at(device.lastSeenAt)}` : undefined;
  return [seen, `Paired ${at(device.pairedAt)}`].filter(Boolean).join(" · ");
}

function listening(status: PhoneLinkStatus): string {
  if (!status.settings.enabled) return "Chats, approvals and terminals from the Bridge phone app on the same Wi-Fi or Tailscale.";
  if (status.lastError) return status.lastError;
  if (!status.listening) return "Not listening yet.";
  const where = status.endpoints[0];
  return where ? `Listening at ${where.replace(/^ws:\/\//, "")}.` : `Listening on port ${status.port}, but this Mac has no network address a phone can reach.`;
}

type Confirm = { kind: "remove"; device: PhoneDevice } | { kind: "reset" };

export function PhoneLinkGroup({ api = bridgeApi }: { api?: PhoneLinkApi }) {
  const [status, setStatus] = useState<PhoneLinkStatus>();
  const [failure, setFailure] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [offer, setOffer] = useState<PhoneOffer>();
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [confirm, setConfirm] = useState<Confirm>();
  const [renaming, setRenaming] = useState<{ device: PhoneDevice; name: string }>();
  const [binding, setBinding] = useState(false);
  const alive = useRef(true);
  const ticket = useRef(0);
  // The code on screen, for withdrawing it when the page goes away.
  const shown = useRef<string>(undefined);
  useEffect(() => { shown.current = offer?.deviceId; }, [offer]);
  useEffect(() => () => {
    // Leaving the page takes the code with it: a photo of it must not pair later.
    if (shown.current) api.cancelPhoneOffer(shown.current).catch(() => {});
  }, [api]);

  const read = useCallback(() => {
    const mine = ++ticket.current;
    return api.phoneLinkStatus().then(
      next => {
        if (alive.current && mine === ticket.current) setStatus(next);
        return next;
      },
      error => {
        if (alive.current && mine === ticket.current) setFailure(friendlyError(error, "Couldn't read the phone link."));
        return undefined;
      },
    );
  }, [api]);

  useEffect(() => {
    alive.current = true;
    void read();
    return () => { alive.current = false; };
  }, [read]);

  // While on: keep "connected" and the listener's state fresh.
  const enabled = status?.settings.enabled ?? false;
  useEffect(() => {
    if (!enabled || offer) return;
    const poll = setInterval(() => { void read(); }, PHONE_STATUS_POLL_MS);
    return () => clearInterval(poll);
  }, [enabled, offer, read]);

  // Just turned on: read quickly until the listener has bound or failed.
  useEffect(() => {
    if (!binding) return;
    const started = Date.now();
    const poll = setInterval(() => {
      if (Date.now() - started > PHONE_BIND_WAIT_MS) {
        clearInterval(poll);
        setBinding(false);
        return;
      }
      void read().then(next => {
        if (alive.current && (!next || next.listening || next.lastError || !next.settings.enabled)) setBinding(false);
      });
    }, PHONE_BIND_POLL_MS);
    return () => clearInterval(poll);
  }, [binding, read]);

  // While a code is on screen: tick the countdown, and read until the phone
  // the code was made for shows up.
  useEffect(() => {
    if (!offer) return;
    const tick = setInterval(() => setNow(Date.now()), 1_000);
    const poll = setInterval(() => {
      void read().then(next => {
        const paired = next?.devices.find(device => device.deviceId === offer.deviceId);
        if (paired && alive.current) {
          setOffer(undefined);
          setNotice(`${paired.name} is paired. Open Bridge on it to see this Mac's chats.`);
        }
      });
    }, PHONE_PAIRING_POLL_MS);
    return () => {
      clearInterval(tick);
      clearInterval(poll);
    };
  }, [offer, read]);

  async function run(work: () => Promise<PhoneLinkStatus>, fallback: string, done?: string) {
    setBusy(true);
    setFailure(undefined);
    setNotice(undefined);
    try {
      const next = await work();
      if (!alive.current) return false;
      setStatus(next);
      if (done) setNotice(done);
      return true;
    } catch (error) {
      if (alive.current) setFailure(friendlyError(error, fallback));
      return false;
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  async function toggle(on: boolean) {
    if (!status) return;
    if (!on) setOffer(undefined);
    setBinding(false);
    await run(async () => {
      const next = await api.savePhoneLinkSettings({ ...status.settings, enabled: on });
      if (alive.current && next.settings.enabled && !next.listening && !next.lastError) setBinding(true);
      return next;
    }, "Couldn't change that.");
  }

  async function copyLink() {
    if (!offer) return;
    try {
      await navigator.clipboard.writeText(offer.link);
      if (alive.current) setNotice("Link copied. It works once, for ten minutes. Paste it only into Bridge on your phone.");
    } catch {
      if (alive.current) setFailure("Couldn't copy the link.");
    }
  }

  async function pair() {
    setBusy(true);
    setFailure(undefined);
    setNotice(undefined);
    try {
      const made = await api.createPhoneOffer();
      if (!alive.current) return;
      setNow(Date.now());
      setOffer(made);
    } catch (error) {
      if (alive.current) setFailure(friendlyError(error, "Couldn't make a pairing code."));
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  /** Hidden is not enough: until the Mac drops it, a photo of the code still pairs. */
  async function cancelOffer() {
    if (!offer) return;
    const withdrawn = offer.deviceId;
    setOffer(undefined);
    shown.current = undefined;
    await run(() => api.cancelPhoneOffer(withdrawn), "Couldn't cancel the code. It stops working when it expires.");
  }

  async function confirmAction() {
    if (!confirm) return;
    const ok = confirm.kind === "remove"
      ? await run(() => api.revokePhoneDevice(confirm.device.deviceId), "Couldn't remove that phone.", `${confirm.device.name} can no longer reach this Mac.`)
      : await run(() => api.resetPhoneLink(), "Couldn't reset pairing.", "Pairing is reset. Pair your phones again to use them.");
    if (ok && alive.current) {
      if (confirm.kind === "reset") setOffer(undefined);
      setConfirm(undefined);
    }
  }

  async function saveName() {
    if (!renaming) return;
    const ok = await run(() => api.renamePhoneDevice(renaming.device.deviceId, renaming.name), "Couldn't rename that phone.");
    if (ok && alive.current) setRenaming(undefined);
  }

  const note = "Directly on your network, end to end encrypted. Not through Bridge Cloud.";
  if (!status) {
    return <SettingsGroup anchor="iphone-control" label="Control from your phone" note={note}>
      {failure
        ? <SettingsRow
          label="Couldn't read the phone link"
          description={<span role="alert" className="text-destructive">{failure}</span>}
          control={<GhostButton onClick={() => { setFailure(undefined); void read(); }}>Retry</GhostButton>}
        />
        : <SkeletonRows label="Loading the phone link" rows={2} trailing />}
    </SettingsGroup>;
  }

  const expired = offer ? Date.parse(offer.expiresAt) <= now : false;
  const ready = status.settings.enabled && status.listening && status.endpoints.length > 0;

  return <SettingsGroup anchor="iphone-control" label="Control from your phone" note={note}>
    <SettingsRow
      anchor="iphone-control-switch"
      label="Let the Bridge phone app in"
      description={<span className={status.settings.enabled && status.lastError ? "text-destructive" : undefined}>{binding ? <SkeletonDot label="Waiting for the listener" /> : listening(status)}</span>}
      control={<Switch checked={status.settings.enabled} disabled={busy} onChange={on => void toggle(on)} label="Let the Bridge phone app in" />}
    />
    {status.devices.map(device => <SettingsRow
      key={device.deviceId}
      lead={<Smartphone size={16} strokeWidth={1.7} aria-hidden="true" />}
      label={device.name}
      adornment={device.connected ? <StatusPill tone="success">Connected</StatusPill> : undefined}
      description={describe(device, now)}
      control={<span className="flex items-center gap-1">
        <TextButton ariaLabel={`Rename ${device.name}`} onClick={() => setRenaming({ device, name: device.name })}>Rename</TextButton>
        <TextButton tone="destructive" ariaLabel={`Remove ${device.name}`} onClick={() => { setNotice(undefined); setConfirm({ kind: "remove", device }); }}>Remove</TextButton>
      </span>}
    />)}
    {ready && !offer && <SettingsRow
      label={status.devices.length === 0 ? "No phone paired yet" : "Pair another phone"}
      description="Scan a code with the Bridge phone app. The phone must be on this Wi-Fi or your Tailscale network."
      control={<PrimaryButton busy={busy} disabled={busy} onClick={() => void pair()}>Pair phone</PrimaryButton>}
    />}
    {offer && <SettingsBlockRow
      anchor="iphone-control-pairing"
      label="Scan with the Bridge phone app"
      description={expired ? "This code expired." : `Works once. Expires in ${countdown(offer.expiresAt, now)}.`}
      action={<TextButton onClick={() => void cancelOffer()}>Cancel</TextButton>}
    >
      <div className="flex flex-wrap items-center gap-5">
        {expired
          ? <div className="grid size-44 shrink-0 place-items-center rounded-lg border border-border">
            <GhostButton busy={busy} disabled={busy} onClick={() => void pair()}>New code</GhostButton>
          </div>
          : <QrCode rows={offer.qr} label="Pairing code for controlling this Mac from the Bridge phone app" />}
        <ol className="min-w-0 flex-1 list-decimal space-y-1.5 pl-4 text-ui text-muted-foreground">
          <li>Open the Bridge phone app and tap Scan code.</li>
          <li>Point it at the code.</li>
          <li className="list-none pt-1">
            <span className="flex items-center gap-2">
              <GhostButton disabled={expired} onClick={() => void copyLink()}>Copy link</GhostButton>
              <SkeletonDot label="Waiting for your phone" />
              <span className="text-meta">This closes when your phone pairs.</span>
            </span>
          </li>
        </ol>
      </div>
    </SettingsBlockRow>}
    {status.devices.length > 0 && <SettingsRow
      anchor="iphone-control-reset"
      label="Reset pairing"
      description="Gives this Mac a new key. Every phone must pair again."
      control={<GhostButton disabled={busy} onClick={() => { setNotice(undefined); setConfirm({ kind: "reset" }); }}>Reset</GhostButton>}
    />}
    {failure && <p role="alert" className="px-3 py-2 text-caption text-destructive">{failure}</p>}
    {notice && <p role="status" className="px-3 py-2 text-caption text-muted-foreground">{notice}</p>}

    <Dialog open={Boolean(confirm)} onOpenChange={open => { if (!open && !busy) setConfirm(undefined); }}>
      <DialogContent aria-label={confirm?.kind === "reset" ? "Reset pairing" : "Remove phone"} className="max-w-md" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{confirm?.kind === "reset" ? "Reset pairing?" : `Remove ${confirm?.kind === "remove" ? confirm.device.name : ""}?`}</DialogTitle>
          <DialogDescription>{confirm?.kind === "reset"
            ? "Every paired phone is disconnected and must scan a new code."
            : "It is disconnected now and can no longer reach this Mac. You can pair it again with a new code."}</DialogDescription>
        </DialogHeader>
        <DialogFooter variant="bare" className="items-center">
          <Button variant="ghost" disabled={busy} onClick={() => setConfirm(undefined)}>Cancel</Button>
          <Button variant="destructive" loading={busy} onClick={() => void confirmAction()}>{confirm?.kind === "reset" ? "Reset" : "Remove"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <Dialog open={Boolean(renaming)} onOpenChange={open => { if (!open && !busy) setRenaming(undefined); }}>
      <DialogContent aria-label="Rename phone" className="max-w-md" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>Rename phone</DialogTitle>
          <DialogDescription>How this Mac lists it.</DialogDescription>
        </DialogHeader>
        <form onSubmit={event => { event.preventDefault(); void saveName(); }}>
          <Input
            aria-label="Phone name"
            value={renaming?.name ?? ""}
            maxLength={64}
            onChange={event => setRenaming(current => (current ? { ...current, name: event.target.value } : current))}
          />
          <DialogFooter variant="bare" className="mt-4 items-center">
            <Button type="button" variant="ghost" disabled={busy} onClick={() => setRenaming(undefined)}>Cancel</Button>
            <Button type="submit" loading={busy} disabled={!renaming?.name.trim()}>Save</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  </SettingsGroup>;
}
