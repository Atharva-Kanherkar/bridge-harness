// The Store's Apps tab: every app Bridge has, where it shows up, whether it
// is on, and a pin.
//
// Core owns the list and the state (`apps/list_apps`). Turning an app off
// removes its launcher entry, its pin, its badge, and its agent tools from
// new chats. The Store is where an app is turned back on, so it never lists
// itself.

import { useState, type ReactNode } from "react";
import { AppWindow, ArrowUpRight, FileWarning, Pin, PinOff, Power, PowerOff, RotateCcw, SearchX, Trash2 } from "lucide-react";
import { BUILTIN_APPS, CARD_APPS, SLOT_LABELS, glyphFor, personalKey, type AppId, type AppKey } from "../apps/registry";
import { MAX_PINS, setPinned, usePins } from "../apps/pins";
import { applyAnswer, loadApps, retryApps, useApps, useAppsStatus, usePersonalApps, useUnreadablePersonalApps, type AppsStatus } from "../apps/store";
import { connectionExtras, connectionLabel } from "./personalAppShared";
import { bridgeApi } from "../api";
import { friendlyError } from "../errors";
import { ScreenHeading } from "./ui/screen";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { MetaLine, SectionHeading } from "@/components/ui/app-page";
import { Button } from "@/components/ui/button";
import { ListRow } from "@/components/ui/list-row";
import { MoreMenu } from "@/components/ui/more-menu";
import { PaneState } from "@/components/ui/pane";
import { SkeletonRows } from "@/components/ui/skeleton";
import type { AppSummary, PersonalAppEntry, UnreadablePersonalApp } from "../protocol/generated/protocol";

type Row = {
  id: string;
  name: string;
  description: string;
  icon: (typeof BUILTIN_APPS)[number]["icon"];
  /** The app opens a screen; card-only apps have none. */
  opens: AppId | null;
  slots: string[];
  summary: AppSummary | undefined;
};

function rows(apps: readonly AppSummary[] | null): Row[] {
  const byId = new Map((apps ?? []).map(app => [app.manifest.id, app]));
  const screens: Row[] = BUILTIN_APPS.filter(app => app.id !== "store").map(app => ({
    id: app.id,
    name: byId.get(app.id)?.manifest.name ?? app.name,
    description: byId.get(app.id)?.manifest.description ?? app.description,
    // The Store is an app screen: it draws the line glyphs, not chat's icons.
    icon: glyphFor({ key: app.id, icon: app.icon }),
    opens: app.id,
    slots: app.slots.map(slot => SLOT_LABELS[slot]),
    summary: byId.get(app.id),
  }));
  const cards: Row[] = CARD_APPS.map(app => ({
    id: app.id,
    name: byId.get(app.id)?.manifest.name ?? app.name,
    description: byId.get(app.id)?.manifest.description ?? app.description,
    icon: app.icon,
    opens: null,
    slots: ["Chat card"],
    summary: byId.get(app.id),
  }));
  return [...screens, ...cards];
}

/** Two columns of rows once the window has room for them. Every row keeps its
 *  own rule, because the last row of a column is not the last of the list. */
const APP_LIST = "grid gap-x-10 @min-[760px]/main:grid-cols-2";

/** Reads with an app's name: pinned, off, or where it shows instead of a screen. */
function RowState({ pinned, off, note }: { pinned?: boolean; off?: boolean; note?: string }) {
  return <>
    {pinned && <Pin size={12} strokeWidth={1.6} className="shrink-0 text-foreground/60" aria-label="Pinned" />}
    {off && <span className="text-meta text-foreground/60">Off</span>}
    {note && <span className="text-meta text-foreground/60">{note}</span>}
  </>;
}

export function StoreApps({ query = "", onOpenApp }: { query?: string; onOpenApp?: (key: AppKey) => void }) {
  const apps = useApps();
  const personal = usePersonalApps();
  const unreadable = useUnreadablePersonalApps();
  const list = useAppsStatus();
  const pins = usePins();
  const [status, setStatus] = useState<string | null>(null);
  const needle = query.trim().toLowerCase();
  const matches = (...text: string[]) => !needle || text.some(value => value.toLowerCase().includes(needle));

  const pin = async (row: Row, pinned: boolean) => {
    if (!row.opens) return;
    const result = await setPinned(row.opens, !pinned);
    setStatus(!result.ok ? result.message : pinned ? `Unpinned ${row.name}.` : `Pinned ${row.name} to the sidebar.`);
  };

  const power = async (row: Row, enabled: boolean) => {
    try {
      applyAnswer(await bridgeApi.setAppEnabled(row.id, !enabled));
      setStatus(enabled ? `Turned ${row.name} off. New chats no longer get its tools.` : `Turned ${row.name} on.`);
    } catch (error) {
      setStatus(friendlyError(error, enabled ? `Couldn't turn ${row.name} off.` : `Couldn't turn ${row.name} on.`));
    }
  };

  const shown = rows(apps).filter(row => matches(row.name, row.description));
  const mine = personal.filter(entry => matches(entry.app.name, entry.app.intent, entry.app.server));
  const broken = unreadable.filter(entry => matches(entry.id));

  return <>
    <ScreenHeading title="Built into Bridge" description="Open an app or manage it from its menu." className="mb-3"
      action={<MetaLine><Pin aria-hidden="true" />{pins.length} of {MAX_PINS} pinned</MetaLine>} />
    <p role="status" className={status ? "mb-3 text-ui text-foreground" : "sr-only"}>{status}</p>
    {list.kind === "failed" && <ListFailure status={list} />}
    {needle && shown.length + mine.length + broken.length === 0
      ? <PaneState icon={SearchX} title="No apps match your search">Try another name, or look in Plugins and Skills.</PaneState>
      : <ul aria-label="Installed apps" className={APP_LIST}>
        {shown.map(row => {
          const enabled = row.summary?.enabled ?? true;
          const pinned = row.summary?.pinned !== null && row.summary?.pinned !== undefined;
          const canDisable = row.summary?.canDisable ?? true;
          const opens = row.opens && enabled && onOpenApp ? row.opens : null;
          return <li key={row.id} data-app={row.id} data-enabled={enabled ? "true" : "false"} className="min-w-0">
            <AppRow icon={row.icon} title={row.name} description={row.description} off={!enabled}
              badge={<RowState pinned={pinned} off={!enabled} note={row.opens ? undefined : row.slots[0]} />}
              onOpen={opens ? () => onOpenApp!(opens) : undefined}
              end={<>
                {!enabled && <Button variant="outline" aria-label={`Turn ${row.name} on`} onClick={() => void power(row, enabled)}><Power aria-hidden="true" />Turn on</Button>}
                <MoreMenu label={`More for ${row.name}`} width={232} actions={[
                  opens && { label: "Open", ariaLabel: `Open ${row.name}`, icon: ArrowUpRight, hint: row.slots.join(" or ").toLowerCase(), onSelect: () => onOpenApp!(opens) },
                  row.opens && enabled && { label: pinned ? "Unpin from sidebar" : "Pin to sidebar", ariaLabel: `${pinned ? "Unpin" : "Pin"} ${row.name}`, icon: pinned ? PinOff : Pin, onSelect: () => void pin(row, pinned) },
                  canDisable && enabled && { label: "Turn off", ariaLabel: `Turn ${row.name} off`, icon: PowerOff, onSelect: () => void power(row, enabled) },
                ]} />
              </>} />
          </li>;
        })}
      </ul>}
    {(!needle || mine.length > 0 || broken.length > 0) && <MyApps apps={mine} unreadable={broken} loaded={apps !== null} failed={list.kind === "failed"} onOpenApp={onOpenApp} onStatus={setStatus} />}
  </>;
}

/** One app: the row opens it, its menu manages it. */
function AppRow({ icon, title, description, badge, off, onOpen, end }: {
  icon: Row["icon"];
  title: string;
  description: ReactNode;
  badge?: ReactNode;
  off: boolean;
  onOpen?: () => void;
  end: ReactNode;
}) {
  const Icon = icon;
  return <ListRow rule="always" className="h-full min-h-[69px]" title={title} badge={badge} description={description} onOpen={onOpen} openLabel={`Open ${title}`} chevron={false} end={end}
    lead={<Icon size={20} strokeWidth={1.6} aria-hidden="true" className={off ? "opacity-50" : "text-foreground/85"} />} />;
}

/** The list could not be read. A first failure has nothing to show; a later
 *  one keeps the last list. Either way the person can try again now. */
function ListFailure({ status }: { status: Extract<AppsStatus, { kind: "failed" }> }) {
  const [retrying, setRetrying] = useState(false);
  const retry = async () => {
    setRetrying(true);
    try { await retryApps(); } finally { setRetrying(false); }
  };
  return <Alert variant="error" className="mb-5">
    <AlertTitle>{status.stale ? "Couldn't refresh your apps" : "Couldn't load your apps"}</AlertTitle>
    <AlertDescription>{status.stale ? `${status.message} Showing the last list.` : status.message}</AlertDescription>
    <AlertAction>
      <Button variant="outline" loading={retrying} onClick={() => void retry()}><RotateCcw aria-hidden="true" />Retry</Button>
    </AlertAction>
  </Alert>;
}

/** The person's own locked apps. Each opens in its own pane, pins like any
 *  app, and can be turned off (its waiting writes are revoked) or deleted.
 *  One Bridge cannot read is listed as such, and can still be deleted. */
function MyApps({ apps, unreadable, loaded, failed, onOpenApp, onStatus }: {
  apps: readonly PersonalAppEntry[];
  unreadable: readonly UnreadablePersonalApp[];
  /** Core has answered at least once; until then nothing here is known. */
  loaded: boolean;
  failed: boolean;
  onOpenApp?: (key: AppKey) => void;
  onStatus: (text: string) => void;
}) {
  const [confirming, setConfirming] = useState<string | null>(null);

  const pin = async (entry: PersonalAppEntry, pinned: boolean) => {
    const result = await setPinned(personalKey(entry.app.id), !pinned);
    onStatus(!result.ok ? result.message : pinned ? `Unpinned ${entry.app.name}.` : `Pinned ${entry.app.name} to the sidebar.`);
  };
  const power = async (entry: PersonalAppEntry) => {
    try {
      applyAnswer(await bridgeApi.setAppEnabled(entry.app.id, !entry.enabled));
      onStatus(entry.enabled ? `Turned ${entry.app.name} off. Writes waiting for approval were cancelled.` : `Turned ${entry.app.name} on.`);
    } catch (error) {
      onStatus(friendlyError(error, entry.enabled ? `Couldn't turn ${entry.app.name} off.` : `Couldn't turn ${entry.app.name} on.`));
    }
  };
  const remove = async (id: string, name: string) => {
    setConfirming(null);
    try {
      await bridgeApi.deletePersonalApp(id);
      await loadApps();
      onStatus(`Deleted ${name}.`);
    } catch (error) {
      onStatus(friendlyError(error, `Couldn't delete ${name}.`));
    }
  };
  const confirmDelete = (id: string, name: string) => confirming === id && <div role="group" aria-label={`Delete ${name}?`} className="flex flex-wrap items-center gap-2 border-b border-foreground/8 py-3 text-ui">
    <span className="min-w-0 flex-1 text-foreground">Delete every version of {name}?</span>
    <Button variant="ghost" onClick={() => setConfirming(null)}>Cancel</Button>
    <Button variant="destructive" onClick={() => void remove(id, name)}>Delete</Button>
  </div>;

  return <section aria-labelledby="my-apps-heading" className="mt-10">
    <SectionHeading id="my-apps-heading" title="My apps" />
    {!loaded
      ? failed
        ? <p className="pt-2 text-ui text-foreground/70">Your apps show here once the list loads.</p>
        : <SkeletonRows label="Loading your apps" rows={2} lead="icon" trailing />
      : apps.length === 0 && unreadable.length === 0
      ? <p className="pt-2 text-ui text-foreground/70">No apps yet. Ask a chat to build one for an MCP server you use, then lock it.</p>
      : <ul aria-label="My apps" className={APP_LIST}>
        {apps.map(entry => {
          const { app, enabled } = entry;
          const pinned = entry.pinned !== null && entry.pinned !== undefined;
          const open = enabled && onOpenApp ? () => onOpenApp(personalKey(app.id)) : undefined;
          return <li key={app.id} data-personal-app={app.id} data-enabled={enabled ? "true" : "false"} className="min-w-0">
            <AppRow icon={AppWindow} title={app.name} off={!enabled} badge={<RowState pinned={pinned} off={!enabled} />} onOpen={open}
              description={<>
                <p>{app.intent}</p>
                <p className="mt-0.5">{[app.server, `via ${connectionLabel(app.harness)}`, ...connectionExtras(app), `v${app.version}`].join(" · ")}</p>
              </>}
              end={<>
                {!enabled && <Button variant="outline" aria-label={`Turn ${app.name} on`} onClick={() => void power(entry)}><Power aria-hidden="true" />Turn on</Button>}
                <MoreMenu label={`More for ${app.name}`} width={232} actions={[
                  open && { label: "Open", ariaLabel: `Open ${app.name}`, icon: ArrowUpRight, onSelect: open },
                  enabled && { label: pinned ? "Unpin from sidebar" : "Pin to sidebar", ariaLabel: `${pinned ? "Unpin" : "Pin"} ${app.name}`, icon: pinned ? PinOff : Pin, onSelect: () => void pin(entry, pinned) },
                  enabled && { label: "Turn off", ariaLabel: `Turn ${app.name} off`, icon: PowerOff, onSelect: () => void power(entry) },
                  { label: "Delete", ariaLabel: `Delete ${app.name}`, icon: Trash2, destructive: true, onSelect: () => setConfirming(app.id) },
                ]} />
              </>} />
            {confirmDelete(app.id, app.name)}
          </li>;
        })}
        {unreadable.map(({ id, version }) => <li key={id} data-personal-app-unreadable={id} className="min-w-0">
          <AppRow icon={FileWarning} title={id} off={false} badge={<span className="text-meta text-foreground/60">Unreadable</span>}
            description={`Bridge can't read this app's stored version ${version}, so it can't open. Your other apps are not affected. Delete it to remove it.`}
            end={<Button variant="destructive-ghost" aria-label={`Delete ${id}`} onClick={() => setConfirming(id)}><Trash2 aria-hidden="true" />Delete</Button>} />
          {confirmDelete(id, id)}
        </li>)}
      </ul>}
  </section>;
}
