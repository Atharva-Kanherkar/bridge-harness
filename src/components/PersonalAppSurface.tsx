import { useEffect, useRef, useState } from "react";
import { AppWindow, ChevronDown, CircleAlert, PowerOff, RotateCcw, Settings, ShieldCheck, Trash2, type LucideIcon } from "lucide-react";
import { bridgeApi } from "../api";
import { loadApps, retryApps, sendSetter, useApps, useAppsStatus, usePersonalApps, useUnreadablePersonalApps } from "../apps/store";
import { friendlyError } from "../errors";
import type { PersonalAppSummary, PersonalAppSurfaceOpen } from "../protocol/generated/protocol";
import { PersonalAppOpenCard } from "./PersonalAppOpenCall";
import { accessSummary, accountName, needsOpencodeOptIn, projectName } from "./personalAppShared";
import { AppPage } from "./ui/app-page";
import { AppToolbar } from "./ui/app-toolbar";
import { Button } from "./ui/button";
import { PaneState } from "./ui/pane";
import { Popover, PopoverPopup, PopoverTrigger } from "./ui/popover";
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
  // The hash and the lock time are the app's identity as much as its version:
  // an app deleted and made again under the same id is version 1 once more,
  // and can even have the same content.
  const contentHash = entry?.app.contentHash;
  const lockedAt = entry?.app.lockedAt;
  const harness = entry?.app.harness;
  const [open, setOpen] = useState<PersonalAppSurfaceOpen>();
  const [failure, setFailure] = useState<OpenFailure>();
  // Each Try again opens afresh.
  const [attempt, setAttempt] = useState(0);
  const [turningOn, setTurningOn] = useState(false);
  const [turnOnError, setTurnOnError] = useState("");
  // Core opened a version the list does not show, and reading the list again
  // did not bring them together: the pane says so instead of mounting it.
  const [unverified, setUnverified] = useState(false);
  // An open that could not be read is made again once without asking.
  const reopened = useRef(false);

  // A newer locked version, or the same id made again, opens afresh from a
  // clean pane: the old surface and anything waiting in it go.
  useResetOnChange([appId, enabled, version, contentHash, lockedAt], () => {
    reopened.current = false;
    setTurnOnError("");
    setUnverified(false);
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
        // Core opened a version the list has not shown yet. The view stays
        // unmounted (see below) while the list is read again: an answer that
        // names this version reopens the pane, anything else is said.
        if (value.contentHash !== contentHash) void loadApps().then(() => { if (current) setUnverified(true); });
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
  }, [appId, enabled, version, contentHash, lockedAt, harness, attempt]);

  const turnOn = async () => {
    if (turningOn) return;
    setTurningOn(true);
    setTurnOnError("");
    try {
      await sendSetter(() => bridgeApi.setAppEnabled(appId, true));
    } catch (reason) {
      // Shown beside the button: the app is still off, so the pane is too.
      setTurnOnError(friendlyError(reason, "Couldn't turn this app on."));
    } finally {
      setTurningOn(false);
    }
  };
  const tryAgain = () => {
    setFailure(undefined);
    setOpen(undefined);
    setUnverified(false);
    setAttempt(count => count + 1);
  };
  /** The card could not read its open. The first time, open again unasked. */
  const expired = (manual: boolean) => {
    if (!manual && reopened.current) return false;
    reopened.current = true;
    tryAgain();
    return true;
  };
  const again = <Button variant="outline" onClick={tryAgain}><RotateCcw aria-hidden="true" />Try again</Button>;

  let body: React.ReactNode;
  if (!entry) {
    // Before the list answers, nothing is known about the app: not deleted.
    if (!loaded) body = list.kind === "failed"
      ? <Notice alert title="Your apps couldn't be read" text={list.message} action={<Button variant="outline" onClick={() => void retryApps()}><RotateCcw aria-hidden="true" />Try again</Button>} />
      : <AppLoading label="Loading your apps" />;
    else if (unreadable.some(app => app.id === appId)) body = <Notice alert title="This app can't open" text="Bridge can't read this app's stored version, so it can't open. You can delete it in the Store." />;
    else body = <Notice icon={Trash2} title="This app was deleted." text="Build it again from a chat whenever you need it." />;
  }
  else if (!enabled) body = <Notice icon={PowerOff} title={`${entry.app.name} is turned off.`} text="Turn it on to open it here and in your chats." action={<>
    <Button variant="outline" loading={turningOn} onClick={() => void turnOn()}>Turn on</Button>
    {turnOnError && <p role="alert" className="basis-full text-ui text-destructive">{turnOnError}</p>}
  </>} />;
  else if (failure?.kind === "opencode-off") body = <Notice alert title={`${entry.app.name} can't open`} text={OPENCODE_APPS_OFF} action={<>
    {onOpenSettings && <Button variant="outline" onClick={onOpenSettings}><Settings aria-hidden="true" />Open Settings</Button>}
    <Button variant="ghost" onClick={tryAgain}><RotateCcw aria-hidden="true" />Try again</Button>
  </>} />;
  else if (failure) body = <Notice alert title={`${entry.app.name} couldn't open`} text={failure.text} action={again} />;
  // The toolbar's name and access come from the list, the view from the open.
  // The view mounts only when both name the same content.
  else if (open && open.contentHash !== contentHash) body = unverified
    ? <Notice alert title={`${entry.app.name} couldn't open`} text="This app changed, and Bridge couldn't read its new version's access. It stays closed until they match." action={<Button variant="outline" onClick={() => { void retryApps(); tryAgain(); }}><RotateCcw aria-hidden="true" />Try again</Button>} />
    : <AppLoading label={`Opening ${entry.app.name}`}>Opening {entry.app.name}…</AppLoading>;
  else if (!open) body = <AppLoading label={`Opening ${entry.app.name}`}>Opening {entry.app.name}…</AppLoading>;
  else body = <PersonalAppOpenCard key={open.openId} openId={open.openId} contentHash={open.contentHash} readOnly={false} onExpired={expired} />;

  return <div className="h-full min-h-0" data-personal-app-surface={appId}>
    <AppPage lead="card" toolbar={<AppToolbar icon={AppWindow} name={entry?.app.name ?? "App"}>{entry && <AppAccess app={entry.app} />}</AppToolbar>}>
      {body}
    </AppPage>
  </div>;
}

/** What the app may do, in one line, and exactly which tools that means. */
function AppAccess({ app }: { app: PersonalAppSummary }) {
  return <Popover>
    <PopoverTrigger render={<Button variant="outline" />}><ShieldCheck aria-hidden="true" />{`Access · ${accessSummary(app)}`}<ChevronDown aria-hidden="true" /></PopoverTrigger>
    <PopoverPopup align="end" aria-label={`What ${app.name} can reach`} className="w-80">
      <p className="mb-3 text-ui leading-relaxed text-foreground/70">{app.intent}</p>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-ui [&_dd]:m-0 [&_dd]:break-words [&_dt]:text-foreground/65">
        <dt>Reads</dt><dd>{app.reads.join(", ") || "None"}</dd>
        <dt>Writes</dt><dd>{app.writes.join(", ") || "None"}</dd>
        <dt>Account</dt><dd>{accountName(app.account)}</dd>
        <dt>Project</dt><dd>{projectName(app.cwd)}</dd>
        <dt>Version</dt><dd>v{app.version}<span className="mt-1 block break-all font-mono text-micro text-foreground/60">{app.contentHash}</span></dd>
      </dl>
    </PopoverPopup>
  </Popover>;
}

function AppLoading({ label, children }: { label: string; children?: React.ReactNode }) {
  return <SkeletonRegion label={label}>
    {children && <p aria-hidden="true" className="mb-4 text-meta text-foreground/65">{children}</p>}
    <Skeleton className="mb-6 h-11 rounded-control" />
    <Skeleton className="mb-3 h-4 w-32 rounded-sm" />
    <Skeleton className="h-40 rounded-control" />
  </SkeletonRegion>;
}

function Notice({ icon = CircleAlert, title, text, action, alert = false }: { icon?: LucideIcon; title: string; text: string; action?: React.ReactNode; alert?: boolean }) {
  return <PaneState icon={icon} title={title} role={alert ? "alert" : "status"} action={action}>{text}</PaneState>;
}
