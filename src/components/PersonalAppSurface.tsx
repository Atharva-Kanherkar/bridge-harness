import { useEffect, useState } from "react";
import { RotateCcw, Settings } from "lucide-react";
import { bridgeApi } from "../api";
import { applyAnswer, retryApps, useApps, useAppsStatus, usePersonalApps, useUnreadablePersonalApps } from "../apps/store";
import { friendlyError } from "../errors";
import type { PersonalAppSurfaceOpen } from "../protocol/generated/protocol";
import { PersonalAppOpenCard } from "./PersonalAppOpenCall";
import { needsOpencodeOptIn } from "./personalAppShared";
import { Button } from "./ui/button";
import { Skeleton, SkeletonRegion } from "./ui/skeleton";
import { useResetOnChange } from "../useResetOnChange";

/** Opens and closes per app, run one at a time across every mount. Core
 *  keeps one surface per app and a new open replaces the last, so an open a
 *  pane abandoned must finish (and close itself) before a newer pane's open
 *  starts; otherwise its late reply would replace the newer one. */
const queues = new Map<string, Promise<unknown>>();

export function serialized<T>(appId: string, task: () => Promise<T>): Promise<T> {
  const next = (queues.get(appId) ?? Promise.resolve()).then(task, task);
  const settled = next.then(() => undefined, () => undefined);
  queues.set(appId, settled);
  void settled.then(() => { if (queues.get(appId) === settled) queues.delete(appId); });
  return next;
}

/** Why the pane could not open the app. A provider the person has not
 *  turned on is a setting to change, not a fault to retry. */
type OpenFailure = { kind: "error"; text: string } | { kind: "opencode-off" };

/** The refusal, read against the setting rather than against its words. */
async function openFailure(reason: unknown, harness: string | undefined): Promise<OpenFailure> {
  if (harness && needsOpencodeOptIn(harness)) {
    // Unknown counts as on: only a setting that says off is reported as off.
    const allowed = await bridgeApi.getAppPreferences().then(prefs => prefs.values.allowOpencodeAppCourier === true, () => true);
    if (!allowed) return { kind: "opencode-off" };
  }
  return { kind: "error", text: friendlyError(reason, "Couldn't open this app.") };
}

export const OPENCODE_APPS_OFF = "Personal apps through OpenCode are off. OpenCode can also make network requests Bridge cannot approve, so these apps stay off until you turn them on in Settings, Permissions, at your own discretion. Or rebuild this app in a Claude Code or Codex chat.";

/**
 * One of the person's own apps, opened from the Store or the launcher. The
 * pane holds a Surface open: core makes it on mount (replacing any earlier
 * one for this app) and drops it, with any write waiting in it, on unmount.
 * Nothing here can name a chat, so calls never ride a chat's process.
 */
export function PersonalAppSurface({ appId, onOpenSettings }: { appId: string; onOpenSettings?: () => void }) {
  const loaded = useApps() !== null;
  const list = useAppsStatus();
  const apps = usePersonalApps();
  const unreadable = useUnreadablePersonalApps();
  const entry = apps.find(item => item.app.id === appId);
  const enabled = entry?.enabled ?? false;
  const version = entry?.app.version;
  const harness = entry?.app.harness;
  const [open, setOpen] = useState<PersonalAppSurfaceOpen>();
  const [failure, setFailure] = useState<OpenFailure>();
  // Each Try again opens afresh.
  const [attempt, setAttempt] = useState(0);

  // A newer locked version opens afresh, from a clean pane.
  useResetOnChange([appId, enabled, version], () => {
    if (!enabled) return;
    setOpen(undefined);
    setFailure(undefined);
  });
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    let made: string | undefined;
    void serialized(appId, async () => {
      // A pane that went away before its turn opens nothing.
      if (!current) return;
      try {
        const value = await bridgeApi.openPersonalAppSurface(appId);
        if (!current) {
          await bridgeApi.closePersonalAppSurface(value.openId).catch(() => undefined);
          return;
        }
        made = value.openId;
        setOpen(value);
      } catch (reason) {
        const why = await openFailure(reason, harness);
        if (current) setFailure(why);
      }
    });
    return () => {
      current = false;
      const openId = made;
      if (openId) void serialized(appId, () => bridgeApi.closePersonalAppSurface(openId).catch(() => undefined));
    };
    // A newer locked version opens afresh, and so does each Try again.
  }, [appId, enabled, version, harness, attempt]);

  const turnOn = async () => {
    try {
      applyAnswer(await bridgeApi.setAppEnabled(appId, true));
    } catch (reason) {
      setFailure({ kind: "error", text: friendlyError(reason, "Couldn't turn this app on.") });
    }
  };
  const tryAgain = () => {
    setFailure(undefined);
    setOpen(undefined);
    setAttempt(count => count + 1);
  };
  const again = <Button size="sm" variant="outline" onClick={tryAgain}><RotateCcw aria-hidden="true" />Try again</Button>;

  let body: React.ReactNode;
  if (!entry) {
    // Before the list answers, nothing is known about the app: not deleted.
    if (!loaded) body = list.kind === "failed"
      ? <Notice role="alert" text={list.message} action={<Button size="sm" variant="outline" onClick={() => void retryApps()}><RotateCcw aria-hidden="true" />Try again</Button>} />
      : <SkeletonRegion label="Loading your apps"><Skeleton className="h-40 rounded-card" /></SkeletonRegion>;
    else if (unreadable.some(app => app.id === appId)) body = <Notice role="alert" text="Bridge can't read this app's stored version, so it can't open. You can delete it in the Store." />;
    else body = <Notice text="This app was deleted." />;
  }
  else if (!enabled) body = <Notice text={`${entry.app.name} is turned off.`} action={<Button size="sm" variant="outline" onClick={() => void turnOn()}>Turn on</Button>} />;
  else if (failure?.kind === "opencode-off") body = <Notice role="alert" text={OPENCODE_APPS_OFF} action={<>
    {onOpenSettings && <Button size="sm" variant="outline" onClick={onOpenSettings}><Settings aria-hidden="true" />Open Settings</Button>}
    <Button size="sm" variant="ghost" onClick={tryAgain}><RotateCcw aria-hidden="true" />Try again</Button>
  </>} />;
  else if (failure) body = <Notice role="alert" text={failure.text} action={again} />;
  else if (!open) body = <SkeletonRegion label={`Opening ${entry.app.name}`}>
    <p aria-hidden="true" className="mb-3 text-xs text-muted-foreground">Opening {entry.app.name}…</p>
    <Skeleton className="h-40 rounded-card" />
  </SkeletonRegion>;
  else body = <PersonalAppOpenCard key={open.openId} openId={open.openId} contentHash={open.contentHash} readOnly={false} />;

  return <div className="h-full min-h-0 overflow-y-auto" data-personal-app-surface={appId}>
    <div className="mx-auto w-full max-w-3xl px-4 py-5 @min-[540px]/main:px-6 @min-[760px]/main:py-6">{body}</div>
  </div>;
}

function Notice({ text, action, role = "status" }: { text: string; action?: React.ReactNode; role?: "status" | "alert" }) {
  return <div role={role} className="flex flex-wrap items-center gap-3 rounded-card border border-dashed border-border px-4 py-3 text-sm text-muted-foreground">
    <span className="min-w-0 flex-1">{text}</span>{action && <span className="flex shrink-0 flex-wrap gap-2">{action}</span>}
  </div>;
}
