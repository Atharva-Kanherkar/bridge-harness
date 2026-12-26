// Settings → Everywhere: the one place to see and manage Bridge Everywhere.
//
// Top to bottom it answers what a person asks in order: is it on, what has it
// done today, what did it suggest and from where, then the keys, the model,
// which apps it reads, what it remembers, which connectors it may read, and
// how to delete what it kept. Every control persists on change through the
// host, which re-checks every rule; the page only shows what it stored.

import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Kbd, KbdGroup } from "@/components/ui/kbd";
import { SkeletonRows } from "@/components/ui/skeleton";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import {
  ACCESS_LABEL, ACCESS_OPTIONS, CAPTURE_OPTIONS, CONNECTOR_STATUS, KIND_LABEL, LOOKUP_OPTIONS, NATIVE_UNSUPPORTED, OUTCOME_LABEL,
  PAUSE_OPTIONS, REASON_LABEL, harnessName, lastTryWords, latencyLabel, pauseForAnHour, pausedNow, percentLabel, resume, sourceChipLabel,
  statusLine, UNRESTRICTED_HARNESSES, allowsUnrestricted, withAppAccess, withConnector, withUnrestricted, type EverywhereNativeStatus,
} from "../../everywhere";
import { MAC_GLYPHS } from "../../lib/platform";
import type { AdapterDescriptor } from "../../types";
import type {
  AppshotDestination, EverywhereAccess, EverywhereConnector, EverywhereHistoryScope, EverywhereOverview, EverywhereRecentAssist, EverywhereSettings,
  EverywhereSettingsSnapshot, EverywhereStats,
} from "../../protocol/generated/protocol";
import { HarnessMark } from "../harnessMarks";
import { relativeTime } from "../workflows/format";
import { PAGES } from "./sections";
import {
  GhostButton, PrimaryButton, Select, SettingsGroup, SettingsPage, SettingsRow, StatusPill, Switch, TextButton, useSavedFlash,
} from "./kit";

const APPSHOT_DESTINATION_OPTIONS: { value: AppshotDestination; label: string; description: string }[] = [
  { value: "automatic", label: "Automatic", description: "The chat you were typing in, else the chat you used in the last minute, else a new chat." },
  { value: "current_chat", label: "Current chat", description: "The chat open in Bridge. With none open, a new chat." },
  { value: "new_chat", label: "New chat", description: "Always a new chat." },
];

/** How often the numbers refresh while the page is open. */
const OVERVIEW_REFRESH_MS = 15_000;
/** How often the last try refreshes: soon after a pause in another app. */
const NATIVE_REFRESH_MS = 4_000;

type Deleting = { scope: EverywhereHistoryScope; title: string; description: string };

export function EverywherePage({ adapters, onError }: {
  adapters: AdapterDescriptor[];
  onError: (message: string) => void;
}) {
  const [snapshot, setSnapshot] = useState<EverywhereSettingsSnapshot>();
  const [overview, setOverview] = useState<EverywhereOverview>();
  const [connectors, setConnectors] = useState<EverywhereConnector[]>();
  const [native, setNative] = useState<EverywhereNativeStatus>(NATIVE_UNSUPPORTED);
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [deleting, setDeleting] = useState<Deleting>();
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteApp, setDeleteApp] = useState("");
  // The harness whose connectors the person is about to allow without read-only limits.
  const [allowing, setAllowing] = useState<string>();
  const [isFlashed, flash] = useSavedFlash();
  const [now, setNow] = useState(() => Date.now());

  const refreshOverview = useCallback(() => {
    bridgeApi.getEverywhereOverview()
      .then(next => { setOverview(next); setNow(Date.now()); })
      .catch(error => onError(friendlyError(error, "Couldn't load Everywhere's numbers.")));
  }, [onError]);

  useEffect(() => {
    let active = true;
    bridgeApi.getEverywhereSettings()
      .then(next => { if (active) setSnapshot(next); })
      .catch(error => onError(friendlyError(error, "Couldn't load the Everywhere settings.")));
    bridgeApi.listEverywhereConnectors()
      .then(next => { if (active) setConnectors(next.connectors); })
      .catch(error => onError(friendlyError(error, "Couldn't list your connectors.")));
    bridgeApi.everywhereNativeStatus()
      .then(next => { if (active) setNative(next); })
      .catch(() => undefined);
    refreshOverview();
    const timer = window.setInterval(refreshOverview, OVERVIEW_REFRESH_MS);
    return () => { active = false; window.clearInterval(timer); };
  }, [onError, refreshOverview]);

  // The edge handle pauses from outside this page, Accessibility is granted
  // in System Settings, and the last try happens in another app: follow all
  // three while the page is open.
  useEffect(() => {
    let active = true;
    const readNative = () => void bridgeApi.everywhereNativeStatus()
      .then(next => { if (active) { setNative(next); setNow(Date.now()); } })
      .catch(() => undefined);
    const timer = window.setInterval(readNative, NATIVE_REFRESH_MS);
    const unlisten = bridgeApi.onEverywhereSettingsChanged(() => {
      bridgeApi.getEverywhereSettings()
        .then(next => { if (active) setSnapshot(next); })
        .catch(() => undefined);
      readNative();
    });
    window.addEventListener("focus", readNative);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener("focus", readNative);
      void unlisten.then(stop => stop());
    };
  }, []);

  // Every write goes through here, so a row only claims "Saved" after the
  // host stored it, and the page shows what the host kept, not what was sent.
  const persist = async (next: EverywhereSettings, key: string) => {
    if (!snapshot) return;
    setSnapshot({ ...snapshot, settings: next });
    setBusy(true);
    try {
      const saved = await bridgeApi.saveEverywhereSettings(next);
      setSnapshot(saved);
      flash(key);
      if (key.startsWith("connector:") || key.startsWith("unrestricted:") || key === "lookups") {
        setConnectors((await bridgeApi.listEverywhereConnectors()).connectors);
      }
      if (key === "enabled") {
        setNative(await bridgeApi.everywhereNativeStatus().catch(() => native));
      }
    } catch (error) {
      onError(friendlyError(error, "Couldn't save the Everywhere settings."));
      bridgeApi.getEverywhereSettings().then(setSnapshot).catch(() => undefined);
    } finally {
      setBusy(false);
    }
  };

  const checkConnectors = async () => {
    setChecking(true);
    try {
      setConnectors((await bridgeApi.listEverywhereConnectors(true)).connectors);
    } catch (error) {
      onError(friendlyError(error, "Couldn't check your connectors."));
    } finally {
      setChecking(false);
    }
  };

  const requestAccess = async () => {
    try {
      setNative(await bridgeApi.requestEverywhereAccess());
    } catch (error) {
      onError(friendlyError(error, "Couldn't open the Accessibility settings."));
    }
  };

  const requestScreenRecording = async () => {
    try {
      setNative(await bridgeApi.requestEverywhereScreenRecording());
    } catch (error) {
      onError(friendlyError(error, "Couldn't open the Screen Recording settings."));
    }
  };

  const confirmDelete = async () => {
    if (!deleting) return;
    setDeleteBusy(true);
    try {
      await bridgeApi.deleteEverywhereHistory(deleting.scope);
      setDeleting(undefined);
      setDeleteApp("");
      refreshOverview();
      setSnapshot(await bridgeApi.getEverywhereSettings());
    } catch (error) {
      onError(friendlyError(error, "Couldn't delete the history."));
    } finally {
      setDeleteBusy(false);
    }
  };

  const settings = snapshot?.settings;
  const status = settings ? statusLine(settings, native, new Date(now)) : null;
  const modelOptions = adapters
    .filter(adapter => adapter.available)
    .flatMap(adapter => adapter.models.map(model => ({
      value: `${adapter.id}:${model.id}`,
      label: `${adapter.label} · ${model.label}`,
      lead: <HarnessMark harness={adapter.id} size={12} />,
    })));
  const modelValue = settings ? `${settings.provider}:${settings.model}` : "";
  const readable = (snapshot?.knownApps ?? []).filter(app => app.access !== "skip");
  const skipped = (snapshot?.knownApps ?? []).filter(app => app.access === "skip");

  return <SettingsPage title={PAGES.everywhere.label} description={PAGES.everywhere.description}>
    <SettingsGroup anchor="everywhere-status" label="Status">
      {!settings || !status
        ? <SkeletonRows label="Loading Everywhere" rows={2} trailing framed={false} />
        : <>
            <SettingsRow
              label={<span className="flex items-center gap-2">Bridge Everywhere <StatusPill tone={status.tone}>{status.label}</StatusPill></span>}
              description={status.detail}
              saved={isFlashed("enabled")}
              control={<Switch label="Bridge Everywhere" checked={settings.enabled} disabled={busy} onChange={next => void persist({ ...settings, enabled: next }, "enabled")} />}
            />
            {settings.enabled && native.supported && <SettingsRow
              anchor="everywhere-last-try"
              label="Last try"
              description={native.lastTry
                ? [lastTryWords(native.lastTry), relativeTime(new Date(native.lastTry.atMs).toISOString(), now)].filter(Boolean).join(" · ")
                : "Nothing yet. Type in another app, then pause."}
            />}
            {settings.enabled && native.supported && !native.accessibility && <SettingsRow
              label="Accessibility"
              description="Bridge reads the field you type in, and writes into it, through Accessibility."
              control={<PrimaryButton onClick={() => void requestAccess()}>Allow</PrimaryButton>}
            />}
            {settings.enabled && <SettingsRow
              label="Pause"
              description={pausedNow(settings, new Date(now)) ? "Nothing is read until you resume." : "Stop reading for an hour. The edge handle pauses too."}
              saved={isFlashed("paused")}
              control={pausedNow(settings, new Date(now))
                ? <GhostButton disabled={busy} onClick={() => void persist(resume(settings), "paused")}>Resume</GhostButton>
                : <GhostButton disabled={busy} onClick={() => void persist(pauseForAnHour(settings, new Date()), "paused")}>Pause for an hour</GhostButton>}
            />}
            <SettingsRow
              anchor="everywhere-practice"
              label="Practice"
              description={native.supported ? "A window with a text field to try a suggestion, Tab twice and Ask." : "The practice field opens in the Mac app."}
              control={<GhostButton disabled={!native.supported} onClick={() => void bridgeApi.openEverywherePractice().catch(error => onError(friendlyError(error, "Couldn't open the practice field.")))}>Open practice field</GhostButton>}
            />
          </>}
    </SettingsGroup>

    <SettingsGroup anchor="everywhere-today" label="Today" note={overview ? weekNote(overview.week) : undefined}>
      {!overview
        ? <SkeletonRows label="Loading today's numbers" rows={1} framed={false} />
        : <div className="grid grid-cols-2 gap-x-6 @min-[560px]/settings:grid-cols-5" aria-label="Today's numbers">
            <Stat label="Suggestions" value={String(overview.today.suggested)} week={`${overview.week.suggested} this week`} />
            <Stat label="Accepted" value={percentLabel(overview.today.acceptanceRateBps)} week={`${overview.today.accepted + overview.today.partial} taken`} />
            <Stat label="Written" value={String(overview.today.written)} week={`${overview.week.written} this week`} />
            <Stat label="Asked" value={String(overview.today.asked)} week={`${overview.week.asked} this week`} />
            <Stat label="Response" value={latencyLabel(overview.today.medianLatencyMs)} week="median" />
          </div>}
    </SettingsGroup>

    <SettingsGroup anchor="everywhere-recent" label="Recent" note={overview ? `${overview.sessionsToday} work ${overview.sessionsToday === 1 ? "session" : "sessions"} today` : undefined}>
      {!overview
        ? <SkeletonRows label="Loading recent suggestions" rows={3} framed={false} />
        : overview.recent.length === 0
          ? <SettingsRow label="Nothing yet" description="Pause while typing in any app and a suggestion appears here with where it came from." />
          : overview.recent.map(item => <RecentRow key={item.id} item={item} now={now} />)}
    </SettingsGroup>

    {settings && <>
      <SettingsGroup anchor="everywhere-keys" label="Keys">
        <SettingsRow
          anchor="everywhere-tab-twice"
          label="Tab twice"
          description="In an empty field, writes the reply. On rough notes, expands them. On a selection, rewrites it. Esc undoes it."
          saved={isFlashed("tabTwice")}
          control={<Switch label="Tab twice" checked={settings.tabTwice} disabled={busy} onChange={next => void persist({ ...settings, tabTwice: next }, "tabTwice")} />}
        />
        <SettingsRow
          anchor="everywhere-ask"
          label={<span className="flex items-center gap-2">Ask <KbdGroup><Kbd>{MAC_GLYPHS.alt}</Kbd><Kbd>{MAC_GLYPHS.meta}</Kbd></KbdGroup></span>}
          description="Hold Option and Command to ask about your work: what you did today, a decision, a number."
          saved={isFlashed("askEnabled")}
          control={<Switch label="Ask" checked={settings.askEnabled} disabled={busy} onChange={next => void persist({ ...settings, askEnabled: next }, "askEnabled")} />}
        />
        <SettingsRow
          label="Start Ask with the app in front"
          description="Ask begins with what is on screen in the app you are in. You can leave it out of each question."
          saved={isFlashed("askIncludeFrontApp")}
          control={<Switch label="Start Ask with the app in front" checked={settings.askIncludeFrontApp} disabled={busy || !settings.askEnabled} onChange={next => void persist({ ...settings, askIncludeFrontApp: next }, "askIncludeFrontApp")} />}
        />
        <SettingsRow
          label="Wait before suggesting"
          description="How long a pause in typing is before a suggestion is asked for."
          saved={isFlashed("pauseMs")}
          control={<Select
            label="Wait before suggesting"
            value={String(settings.pauseMs)}
            disabled={busy}
            options={[...new Set([...PAUSE_OPTIONS, settings.pauseMs])].sort((a, b) => a - b).map(ms => ({ value: String(ms), label: latencyLabel(ms) }))}
            onChange={value => void persist({ ...settings, pauseMs: Number(value) }, "pauseMs")}
          />}
        />
        <SettingsRow
          label="Edge handle"
          description="A small handle at the edge of the screen. Click it to pause or resume."
          saved={isFlashed("showEdgeHandle")}
          control={<Switch label="Edge handle" checked={settings.showEdgeHandle} disabled={busy} onChange={next => void persist({ ...settings, showEdgeHandle: next }, "showEdgeHandle")} />}
        />
      </SettingsGroup>

      <SettingsGroup anchor="everywhere-appshots" label="Appshots" note="Password managers and private windows are never captured">
        <SettingsRow
          anchor="everywhere-appshots-switch"
          label={<span className="flex items-center gap-2">Appshots <KbdGroup><Kbd>Left {MAC_GLYPHS.alt}</Kbd><Kbd>Right {MAC_GLYPHS.alt}</Kbd></KbdGroup></span>}
          description={native.supported
            ? "Press both Option keys in any app to attach its window, as a picture and its text, to a chat. Bridge's own window comes as a picture only. Nothing is sent until you send it."
            : "Appshots run in the Mac app."}
          saved={isFlashed("appshots")}
          control={<Switch label="Appshots" checked={settings.appshots ?? false} disabled={busy} onChange={next => void persist({ ...settings, appshots: next }, "appshots")} />}
        />
        <SettingsRow
          anchor="everywhere-appshot-destination"
          label="Destination"
          description={APPSHOT_DESTINATION_OPTIONS.find(option => option.value === (settings.appshotDestination ?? "automatic"))?.description}
          saved={isFlashed("appshotDestination")}
          control={<Select
            label="Appshot destination"
            value={settings.appshotDestination ?? "automatic"}
            disabled={busy || !settings.appshots}
            options={APPSHOT_DESTINATION_OPTIONS.map(({ value, label }) => ({ value, label }))}
            onChange={value => void persist({ ...settings, appshotDestination: value as AppshotDestination }, "appshotDestination")}
          />}
        />
        {settings.appshots && native.supported && <SettingsRow
          label="Accessibility"
          description="Needed for the shortcut and for the window's text."
          control={native.accessibility
            ? <StatusPill tone="success">Allowed</StatusPill>
            : <PrimaryButton onClick={() => void requestAccess()}>Allow</PrimaryButton>}
        />}
        {settings.appshots && native.supported && <SettingsRow
          label="Screen Recording"
          description={`Needed for the picture. Without it, an appshot carries only the window's text.${native.screenRecording ? "" : " Restart Bridge after you allow it."}`}
          control={native.screenRecording
            ? <StatusPill tone="success">Allowed</StatusPill>
            : <PrimaryButton onClick={() => void requestScreenRecording()}>Allow</PrimaryButton>}
        />}
      </SettingsGroup>

      <SettingsGroup anchor="everywhere-model" label="Model">
        <SettingsRow
          label="Model"
          description="Runs on your own harness sign-in. A small model keeps suggestions under a second."
          saved={isFlashed("model")}
          control={<Select
            label="Everywhere model"
            value={modelValue}
            disabled={busy}
            options={modelOptions.some(option => option.value === modelValue) ? modelOptions : [{ value: modelValue, label: modelValue }, ...modelOptions]}
            onChange={value => {
              const separator = value.indexOf(":");
              const provider = separator === -1 ? value : value.slice(0, separator);
              const model = separator === -1 ? "" : value.slice(separator + 1);
              void persist({ ...settings, provider, model }, "model");
            }}
          />}
        />
      </SettingsGroup>

      <SettingsGroup anchor="everywhere-apps" label="Apps" note="Password managers, password fields and private windows are never read">
        <SettingsRow
          anchor="everywhere-default-access"
          label="Apps you have not chosen for"
          description="Terminals, code editors and Bridge itself start off until you choose."
          saved={isFlashed("defaultAccess")}
          control={<Select
            label="Apps you have not chosen for"
            value={settings.defaultAccess}
            disabled={busy}
            options={ACCESS_OPTIONS}
            onChange={value => void persist({ ...settings, defaultAccess: value as EverywhereAccess }, "defaultAccess")}
          />}
        />
        {readable.map(app => <SettingsRow
          key={app.bundleId}
          label={app.name}
          description={[REASON_LABEL[app.reason], app.lastSeenAt ? `seen ${relativeTime(app.lastSeenAt, now) ?? ""}` : null].filter(Boolean).join(" · ")}
          saved={isFlashed(`app:${app.bundleId}`)}
          control={<Select
            label={`${app.name} access`}
            value={app.access === "skip" ? "off" : app.access}
            disabled={busy}
            options={ACCESS_OPTIONS}
            onChange={value => void persist(withAppAccess(settings, app.bundleId, app.name, value as EverywhereAccess), `app:${app.bundleId}`)}
          />}
        />)}
        {skipped.length > 0 && <SettingsRow
          label="Never read"
          description={skipped.map(app => app.name).join(", ")}
          control={<StatusPill>{ACCESS_LABEL.skip}</StatusPill>}
        />}
      </SettingsGroup>

      <SettingsGroup anchor="everywhere-remembered" label="What is remembered" note="Only on this Mac">
        <SettingsRow
          anchor="everywhere-capture"
          label="Remember"
          description={CAPTURE_OPTIONS.find(option => option.value === settings.captureLevel)?.description}
          saved={isFlashed("captureLevel")}
          control={<Select
            label="What Everywhere remembers"
            value={settings.captureLevel}
            disabled={busy}
            options={CAPTURE_OPTIONS}
            onChange={value => void persist({ ...settings, captureLevel: value as EverywhereSettings["captureLevel"] }, "captureLevel")}
          />}
        />
        <SettingsRow
          anchor="everywhere-screen-share"
          label="Hide in screen shares"
          description="Asks macOS to keep suggestions, Ask and the edge handle out of screen shares and screenshots. On macOS 15 and later, some sharing apps can still see them."
          saved={isFlashed("hideFromScreenShare")}
          control={<Switch label="Hide in screen shares" checked={settings.hideFromScreenShare} disabled={busy} onChange={next => void persist({ ...settings, hideFromScreenShare: next }, "hideFromScreenShare")} />}
        />
      </SettingsGroup>

      <SettingsGroup
        anchor="everywhere-connectors"
        label="Connectors"
        note={<TextButton busy={checking} disabled={checking} onClick={() => void checkConnectors()}>Check again</TextButton>}
      >
        <SettingsRow
          anchor="everywhere-lookups"
          label="Read connectors"
          description="At most four calls per answer, only to the connectors switched on below. Claude Code's are read-only."
          saved={isFlashed("lookups")}
          control={<Select
            label="Read connectors"
            value={settings.connectorLookups}
            disabled={busy}
            options={LOOKUP_OPTIONS}
            onChange={value => void persist({ ...settings, connectorLookups: value as EverywhereSettings["connectorLookups"] }, "lookups")}
          />}
        />
        {UNRESTRICTED_HARNESSES.filter(harness => connectors?.some(connector => connector.harness === harness)).map(harness => <SettingsRow
          key={harness}
          anchor={`everywhere-${harness}-connectors`}
          label={`${harnessName(harness)} connectors`}
          description={`${harnessName(harness)} cannot be held to read-only tools. When on, Ask may use any tool of the ${harnessName(harness)} connectors you switch on below, at your own risk. Typing never does.`}
          saved={isFlashed(`unrestricted:${harness}`)}
          control={<Switch
            label={`Use ${harnessName(harness)} connectors`}
            checked={allowsUnrestricted(settings, harness)}
            disabled={busy || settings.connectorLookups === "off"}
            onChange={next => next ? setAllowing(harness) : void persist(withUnrestricted(settings, harness, false), `unrestricted:${harness}`)}
          />}
        />)}
        {connectors === undefined
          ? <SkeletonRows label="Loading connectors" rows={2} trailing framed={false} />
          : connectors.length === 0
            ? <SettingsRow label="No connectors yet" description="Connect Linear, Slack, Gmail or another tool in Claude Code or Codex, then check again." />
            : connectors.map(connector => <ConnectorRow
                key={`${connector.harness}:${connector.server}`}
                connector={connector}
                disabled={busy || settings.connectorLookups === "off"}
                saved={isFlashed(`connector:${connector.harness}:${connector.server}`)}
                onChange={next => void persist(withConnector(settings, connector, next), `connector:${connector.harness}:${connector.server}`)}
              />)}
      </SettingsGroup>

      <SettingsGroup anchor="everywhere-history" label="History">
        <SettingsRow
          label="Delete one app's history"
          description="Its work sessions, remembered activity, suggestions and writing samples."
          control={<span className="flex items-center gap-2">
            <Select
              label="App to delete"
              value={deleteApp}
              placeholder="Choose an app"
              width="w-40"
              options={(snapshot?.knownApps ?? []).map(app => ({ value: app.bundleId, label: app.name }))}
              onChange={setDeleteApp}
            />
            <TextButton tone="destructive" disabled={!deleteApp} onClick={() => {
              const app = snapshot?.knownApps.find(candidate => candidate.bundleId === deleteApp);
              if (app) setDeleting({ scope: { kind: "app", bundleId: app.bundleId }, title: `Delete ${app.name}'s history?`, description: `Everything Everywhere kept from ${app.name} is deleted from this Mac. Your settings for it stay.` });
            }}>Delete</TextButton>
          </span>}
        />
        <SettingsRow
          label="Delete all history"
          description="Every work session, remembered activity, suggestion and writing sample. Settings stay."
          control={<TextButton tone="destructive" onClick={() => setDeleting({ scope: { kind: "all" }, title: "Delete all Everywhere history?", description: "Every work session, remembered activity, suggestion and writing sample is deleted from this Mac. This cannot be undone." })}>Delete all</TextButton>}
        />
      </SettingsGroup>
    </>}

    <Dialog open={Boolean(allowing)} onOpenChange={open => { if (!open) setAllowing(undefined); }}>
      <DialogContent aria-label={`Let Ask use ${harnessName(allowing ?? "")}'s connectors?`} className="max-w-md" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>Let Ask use {harnessName(allowing ?? "")}'s connectors?</DialogTitle>
          <DialogDescription>
            {harnessName(allowing ?? "")} cannot be limited to reading. When you ask, it may use any tool of the connectors you switch on, including ones that send, change or delete. Bridge turns off its other tools, stops a lookup that does anything else, and shows every call it made. Typing never uses it.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter variant="bare" className="items-center">
          <Button variant="ghost" onClick={() => setAllowing(undefined)}>Cancel</Button>
          <Button variant="destructive" onClick={() => {
            const harness = allowing;
            setAllowing(undefined);
            if (harness && settings) void persist(withUnrestricted(settings, harness, true), `unrestricted:${harness}`);
          }}>Turn on at my own risk</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <Dialog open={Boolean(deleting)} onOpenChange={open => { if (!open && !deleteBusy) setDeleting(undefined); }}>
      <DialogContent aria-label={deleting?.title ?? "Delete history"} className="max-w-md" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{deleting?.title}</DialogTitle>
          <DialogDescription>{deleting?.description}</DialogDescription>
        </DialogHeader>
        <DialogFooter variant="bare" className="items-center">
          <Button variant="ghost" disabled={deleteBusy} onClick={() => setDeleting(undefined)}>Cancel</Button>
          <Button variant="destructive" loading={deleteBusy} onClick={() => void confirmDelete()}>Delete</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </SettingsPage>;
}

function weekNote(week: EverywhereStats): string {
  return `Last 7 days: ${week.suggested} suggestions, ${percentLabel(week.acceptanceRateBps)} accepted`;
}

function Stat({ label, value, week }: { label: string; value: string; week: string }) {
  return <div className="py-3">
    <p className="text-meta text-foreground/65">{label}</p>
    <p className="mt-0.5 font-display text-title font-semibold tabular-nums tracking-tight text-foreground">{value}</p>
    <p className="mt-0.5 text-meta tabular-nums text-foreground/65">{week}</p>
  </div>;
}

function RecentRow({ item, now }: { item: EverywhereRecentAssist; now: number }) {
  const title = item.kind === "ask" ? KIND_LABEL.ask : `${KIND_LABEL[item.kind]} in ${item.appName}`;
  const preview = item.preview.trim()
    ? item.preview.trim()
    : item.kind === "ask" ? "Questions and answers are not kept." : "The text is not kept for this app.";
  const chip = sourceChipLabel(item.sources);
  return <SettingsRow
    label={title}
    description={<span className="block">
      <span className="line-clamp-2">{preview}</span>
      {chip && <span className="mt-1 block text-meta text-faint">{chip}</span>}
    </span>}
    control={<span className="flex shrink-0 flex-col items-end gap-1">
      {item.outcome && <StatusPill tone={item.outcome === "accepted" || item.outcome === "partial" ? "success" : "neutral"}>{OUTCOME_LABEL[item.outcome]}</StatusPill>}
      <span className="text-meta tabular-nums text-faint">{[relativeTime(item.createdAt, now), item.latencyMs ? latencyLabel(item.latencyMs) : null].filter(Boolean).join(" · ")}</span>
    </span>}
  />;
}

function ConnectorRow({ connector, disabled, saved, onChange }: {
  connector: EverywhereConnector;
  disabled: boolean;
  saved: boolean;
  onChange: (next: boolean) => void;
}) {
  const status = CONNECTOR_STATUS[connector.status];
  const through = `Through ${harnessName(connector.harness)}`;
  return <SettingsRow
    lead={<HarnessMark harness={connector.harness} size={14} />}
    label={<span className="flex items-center gap-2">
      {connector.displayName}
      <StatusPill tone={status.tone}>{status.label}</StatusPill>
      {!connector.readOnly && <StatusPill tone="warning">All tools</StatusPill>}
    </span>}
    description={!connector.usable && connector.reason
      ? connector.reason
      : connector.readOnly ? through : `${through}. Ask may use any of its tools.`}
    saved={saved}
    control={<Switch
      label={`${connector.readOnly ? "Read" : "Use"} ${connector.displayName}`}
      checked={connector.usable && connector.enabled}
      disabled={disabled || !connector.usable}
      onChange={onChange}
    />}
  />;
}
