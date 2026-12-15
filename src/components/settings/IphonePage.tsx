// Settings > iPhone: pair the person's iPhone through Bridge Cloud, and choose
// what this Mac sends it: notifications, and the menu bar's agent limits as a
// Live Activity on the Dynamic Island. The pairing link is a password for ten
// minutes, so it is shown as a QR code and never stored.
import { useCallback, useEffect, useRef, useState } from "react";
import { Smartphone } from "lucide-react";
import { bridgeApi } from "../../api";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { SkeletonDot, SkeletonRows } from "@/components/ui/skeleton";
import { friendlyError } from "../../errors";
import type { Companion, CompanionList, CompanionNotifyKind, CompanionPairing, CompanionSettings } from "../../protocol/generated/protocol";
import { relativeTime } from "../workflows/format";
import { GhostButton, PrimaryButton, SettingsBlockRow, SettingsGroup, SettingsPage, SettingsRow, Switch, TextButton } from "./kit";

export type IphoneApi = Pick<typeof bridgeApi, "listCompanions" | "beginCompanionPairing" | "removeCompanion" | "saveCompanionSettings" | "sendCompanionTest" | "onAccountChanged">;

/** How often the list is read again while a pairing code is on screen. */
export const PAIRING_POLL_MS = 3_000;

const KIND_COPY: Record<CompanionNotifyKind, { label: string; description: string }> = {
  needs_you: { label: "Needs you", description: "A chat is waiting for an answer or an approval." },
  posted: { label: "An agent asks for you", description: "A decision or a blocker, in the agent's own words." },
  failed: { label: "Turn failed", description: "A chat's turn ended with an error." },
  finished: { label: "Turn completed", description: "A chat finished its turn." },
  escalation: { label: "A result is waiting", description: "An agent stopped before it read a worker's update." },
};
const KINDS: CompanionNotifyKind[] = ["needs_you", "posted", "failed", "finished", "escalation"];

/** `iPhone17,1` is what the phone reports; people know it by its name. */
function modelName(model: string | null | undefined): string | undefined {
  if (!model) return undefined;
  return model.startsWith("iPhone") ? "iPhone" : model;
}

function describe(companion: Companion): string {
  const parts = [
    modelName(companion.model),
    `Paired ${relativeTime(companion.pairedAt, Date.now()) ?? "recently"}`,
    companion.notifications ? "Notifications on" : "Notifications off on the iPhone",
    companion.liveActivity ? "Live Activity on" : undefined,
  ];
  return parts.filter(Boolean).join(" · ");
}

/** The QR code as the core drew it, black on white whatever the theme: a camera reads that best. */
function QrCode({ rows, label }: { rows: string[]; label: string }) {
  const margin = 4;
  const side = rows.length + margin * 2;
  const path = rows
    .flatMap((row, y) => [...row].map((module, x) => (module === "1" ? `M${x + margin} ${y + margin}h1v1h-1z` : "")))
    .join("");
  return <svg role="img" aria-label={label} viewBox={`0 0 ${side} ${side}`} shapeRendering="crispEdges" className="size-44 shrink-0 rounded-lg bg-white">
    <path d={path} className="fill-black" />
  </svg>;
}

function countdown(expiresAt: string, now: number): string {
  const left = Math.max(0, Math.round((Date.parse(expiresAt) - now) / 1000));
  return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
}

export function IphonePage({ api = bridgeApi, onOpenAccount }: { api?: IphoneApi; onOpenAccount?: () => void }) {
  const [list, setList] = useState<CompanionList>();
  const [readFailure, setReadFailure] = useState<string>();
  const [failure, setFailure] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [pairing, setPairing] = useState<CompanionPairing>();
  const [pairingBusy, setPairingBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [removing, setRemoving] = useState<Companion>();
  const [removeBusy, setRemoveBusy] = useState(false);
  const [testBusy, setTestBusy] = useState(false);
  const alive = useRef(true);
  const ticket = useRef(0);
  /** Phones already paired when the code was shown: a new id is the one that just paired. */
  const pairedBefore = useRef<Set<string>>(new Set());

  const read = useCallback(() => {
    const mine = ++ticket.current;
    return api.listCompanions().then(
      next => {
        if (!alive.current || mine !== ticket.current) return next;
        setList(next);
        setReadFailure(undefined);
        return next;
      },
      error => {
        if (alive.current && mine === ticket.current) setReadFailure(friendlyError(error, "Couldn't read your iPhones."));
        return undefined;
      },
    );
  }, [api]);

  useEffect(() => {
    alive.current = true;
    void read();
    let unlisten: (() => void) | undefined;
    void api.onAccountChanged(() => { void read(); }).then(fn => {
      if (alive.current) unlisten = fn; else fn();
    });
    return () => {
      alive.current = false;
      unlisten?.();
    };
  }, [api, read]);

  // While a code is on screen: tick the countdown, and read the list until
  // a new phone shows up or the code runs out.
  useEffect(() => {
    if (!pairing) return;
    const tick = setInterval(() => setNow(Date.now()), 1_000);
    const poll = setInterval(() => {
      void read().then(next => {
        const fresh = next?.companions.find(companion => !pairedBefore.current.has(companion.id));
        if (fresh && alive.current) {
          setPairing(undefined);
          setNotice(`${fresh.name} is connected. Notifications and your agent limits will show up there.`);
        }
      });
    }, PAIRING_POLL_MS);
    return () => {
      clearInterval(tick);
      clearInterval(poll);
    };
  }, [pairing, read]);

  async function beginPairing() {
    setFailure(undefined);
    setNotice(undefined);
    setPairingBusy(true);
    pairedBefore.current = new Set(list?.companions.map(companion => companion.id));
    try {
      const code = await api.beginCompanionPairing();
      if (!alive.current) return;
      setNow(Date.now());
      setPairing(code);
    } catch (error) {
      if (alive.current) setFailure(friendlyError(error, "Couldn't start pairing."));
    } finally {
      if (alive.current) setPairingBusy(false);
    }
  }

  async function copyLink() {
    if (!pairing) return;
    try {
      await navigator.clipboard.writeText(pairing.url);
      if (alive.current) setNotice("Link copied. It works once, for ten minutes. Open it on your iPhone only.");
    } catch {
      if (alive.current) setFailure("Couldn't copy the link.");
    }
  }

  async function confirmRemove() {
    if (!removing) return;
    setRemoveBusy(true);
    setFailure(undefined);
    try {
      const next = await api.removeCompanion(removing.id);
      if (!alive.current) return;
      setList(next);
      setNotice(`${removing.name} is no longer connected.`);
      setRemoving(undefined);
    } catch (error) {
      if (alive.current) setFailure(friendlyError(error, "Couldn't remove that iPhone."));
    } finally {
      if (alive.current) setRemoveBusy(false);
    }
  }

  async function save(next: CompanionSettings) {
    if (!list) return;
    const previous = list.settings;
    setList({ ...list, settings: next });
    setFailure(undefined);
    try {
      const saved = await api.saveCompanionSettings(next);
      if (alive.current) setList(current => (current ? { ...current, settings: saved } : current));
    } catch (error) {
      if (!alive.current) return;
      setList(current => (current ? { ...current, settings: previous } : current));
      setFailure(friendlyError(error, "Couldn't save that."));
    }
  }

  async function sendTest() {
    setTestBusy(true);
    setFailure(undefined);
    setNotice(undefined);
    try {
      const result = await api.sendCompanionTest();
      if (!alive.current) return;
      setNotice(result.delivered === result.companions
        ? `Sent to ${result.delivered} iPhone${result.delivered === 1 ? "" : "s"}.`
        : `Sent to ${result.delivered} of ${result.companions} iPhones. Open Bridge on the others to reconnect them.`);
    } catch (error) {
      if (alive.current) setFailure(friendlyError(error, "Couldn't send a test."));
    } finally {
      if (alive.current) setTestBusy(false);
    }
  }

  const description = "Bridge's notifications on your iPhone, and your agent limits on its Dynamic Island and Lock Screen. Sent through Bridge Cloud.";

  if (!list) {
    return <SettingsPage title="iPhone" description={description}>
      {readFailure
        ? <SettingsGroup anchor="iphone-devices" label="Your iPhones">
          <SettingsRow
            label="Couldn't read your iPhones"
            description={<span role="alert" className="text-destructive">{readFailure}</span>}
            control={<GhostButton onClick={() => void read()}>Retry</GhostButton>}
          />
        </SettingsGroup>
        : <SkeletonRows label="Loading your iPhones" rows={3} trailing />}
    </SettingsPage>;
  }

  const { settings } = list;
  const expired = pairing ? Date.parse(pairing.expiresAt) <= now : false;
  const problem = failure ?? readFailure ?? list.lastError ?? undefined;

  return <SettingsPage title="iPhone" description={description}>
    <SettingsGroup anchor="iphone-devices" label="Your iPhones" note={list.available ? "Paired to your Bridge account, on every Mac you sign in to." : undefined}>
      {!list.available && <SettingsRow
        lead={<Smartphone size={16} strokeWidth={1.7} aria-hidden="true" />}
        label="Not connected"
        description={list.reason}
        control={onOpenAccount ? <GhostButton onClick={onOpenAccount}>Open Account</GhostButton> : undefined}
      />}
      {list.available && list.companions.map(companion => <SettingsRow
        key={companion.id}
        lead={<Smartphone size={16} strokeWidth={1.7} aria-hidden="true" />}
        label={companion.name}
        description={describe(companion)}
        control={<TextButton tone="destructive" ariaLabel={`Remove ${companion.name}`} onClick={() => { setNotice(undefined); setRemoving(companion); }}>Remove</TextButton>}
      />)}
      {list.available && !pairing && <SettingsRow
        label={list.companions.length === 0 ? "No iPhone connected yet" : "Connect another iPhone"}
        description="Scan a code with your iPhone's camera. It opens Bridge for iPhone and connects it."
        control={<PrimaryButton busy={pairingBusy} disabled={pairingBusy} onClick={() => void beginPairing()}>Connect iPhone</PrimaryButton>}
      />}
      {list.available && pairing && <SettingsBlockRow
        anchor="iphone-pairing"
        label="Scan with your iPhone"
        description={expired ? "This code expired." : `Works once. Expires in ${countdown(pairing.expiresAt, now)}.`}
        action={<TextButton onClick={() => setPairing(undefined)}>Cancel</TextButton>}
      >
        <div className="flex flex-wrap items-center gap-5">
          {expired
            ? <div className="grid size-44 shrink-0 place-items-center rounded-lg border border-border">
              <GhostButton busy={pairingBusy} disabled={pairingBusy} onClick={() => void beginPairing()}>New code</GhostButton>
            </div>
            : <QrCode rows={pairing.qr} label="Pairing code for Bridge for iPhone" />}
          <ol className="min-w-0 flex-1 list-decimal space-y-1.5 pl-4 text-ui text-muted-foreground">
            <li>Install Bridge for iPhone.</li>
            <li>Point the iPhone's Camera at the code and tap the link it shows.</li>
            <li>Allow notifications when Bridge asks.</li>
            <li className="list-none pt-1">
              <span className="flex items-center gap-2">
                <GhostButton disabled={expired} onClick={() => void copyLink()}>Copy link</GhostButton>
                <SkeletonDot label="Waiting for your iPhone" />
                <span className="text-meta">This closes when your iPhone connects.</span>
              </span>
            </li>
          </ol>
        </div>
      </SettingsBlockRow>}
      {problem && <p role="alert" className="px-3 py-2 text-meta text-destructive">{problem}</p>}
      {notice && <p role="status" className="px-3 py-2 text-meta text-muted-foreground">{notice}</p>}
    </SettingsGroup>

    <SettingsGroup anchor="iphone-sends" label="What this Mac sends" note={list.available && list.companions.length > 0 ? "Your other Macs keep their own choices." : "Takes effect once an iPhone is connected."}>
      <SettingsRow
        anchor="iphone-limits"
        label="Agent limits on the Dynamic Island"
        description="Claude, Codex and the other limits from the menu bar, how many chats are working, and what waits for you. Updates when they change."
        control={<Switch checked={settings.limits} onChange={limits => void save({ ...settings, limits })} label="Agent limits on the Dynamic Island" />}
      />
      <SettingsRow
        anchor="iphone-notifications"
        label="Notifications"
        description="The notices you pick below. With a Live Activity running they show on the Dynamic Island."
        control={<Switch checked={settings.notifications} onChange={notifications => void save({ ...settings, notifications })} label="Notifications on iPhone" />}
      />
      {KINDS.map(kind => <SettingsRow
        key={kind}
        className="ml-6"
        disabled={!settings.notifications}
        label={KIND_COPY[kind].label}
        description={KIND_COPY[kind].description}
        control={<Switch
          checked={settings.notifyKinds.includes(kind)}
          disabled={!settings.notifications}
          onChange={on => void save({ ...settings, notifyKinds: on ? [...settings.notifyKinds, kind] : settings.notifyKinds.filter(k => k !== kind) })}
          label={`${KIND_COPY[kind].label} on iPhone`}
        />}
      />)}
      {list.available && list.companions.length > 0 && <SettingsRow
        anchor="iphone-test"
        label="Send a test notification"
        description="Check that your iPhone gets notifications from this Mac."
        control={<GhostButton busy={testBusy} disabled={testBusy} onClick={() => void sendTest()}>Send test</GhostButton>}
      />}
    </SettingsGroup>

    <Dialog open={Boolean(removing)} onOpenChange={open => { if (!open && !removeBusy) setRemoving(undefined); }}>
      <DialogContent aria-label="Remove iPhone" className="max-w-md" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>Remove {removing?.name}?</DialogTitle>
          <DialogDescription>It stops getting notifications and agent limits from all your Macs. You can connect it again with a new code.</DialogDescription>
        </DialogHeader>
        <DialogFooter variant="bare" className="items-center">
          <Button variant="ghost" disabled={removeBusy} onClick={() => setRemoving(undefined)}>Cancel</Button>
          <Button variant="destructive" loading={removeBusy} onClick={() => void confirmRemove()}>Remove</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </SettingsPage>;
}
