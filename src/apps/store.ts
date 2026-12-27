// The apps as core reports them: which are on, where each is pinned, and what
// each is waiting on. One module-level store, so the launcher, the sidebar
// and the Store read the same list and redraw together.
//
// Core owns the truth. This store reads `apps/list_apps`, rereads on
// `apps/changed` (a burst collapses into one read every 250 ms), and keeps
// only the newest answer: reads and setters take a number when they are sent,
// and an answer or a failure older than the newest one settled is dropped.
// Until the first answer arrives every built-in but a beta one reads
// as on, unpinned and quiet, which is what a fresh install looks like.
//
// A read that fails never reads as an empty list: the status says it failed,
// the last list stays, and the store tries again a few times on its own.

import { useSyncExternalStore } from "react";
import { bridgeApi } from "../api";
import { friendlyError } from "../errors";
import type { AppSummary, ListAppsResult, PersonalAppEntry, UnreadablePersonalApp } from "../protocol/generated/protocol";
import { BUILTIN_APPS, keyOfCoreId, personalEntries, type AppBadges, type AppKey, type BuiltinApp, type LaunchEntry, isAppId } from "./registry";

export const COALESCE_MS = 250;
/** After a failed read, the waits before each automatic retry. Then it stops
 *  until a hint arrives or the person retries. */
export const RETRY_DELAYS_MS = [1000, 2000, 4000] as const;
/** Where slice 1 kept pins in this browser. Read once for the import. */
export const PINS_KEY = "bridge.apps.pins.v1";
export const MAX_PINS = 3;

/** Where the list stands. `failed` with `stale` keeps an earlier list on
 *  screen; without it nothing has loaded yet. */
export type AppsStatus =
  | { kind: "loading" }
  | { kind: "ready" }
  | { kind: "failed"; message: string; stale: boolean };

type Snapshot = {
  apps: readonly AppSummary[] | null;
  personal: readonly PersonalAppEntry[];
  unreadable: readonly UnreadablePersonalApp[];
  status: AppsStatus;
};

const LOADING: AppsStatus = { kind: "loading" };
const READY: AppsStatus = { kind: "ready" };
const EMPTY: Snapshot = { apps: null, personal: [], unreadable: [], status: LOADING };
let snapshot: Snapshot = EMPTY;
const listeners = new Set<() => void>();
let started = false;
let unlisten: (() => void) | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retries = 0;
/** The number of the newest request sent, a read or a setter. */
let requested = 0;
/** The newest read sent. Only its failure is reported. */
let latestRead = 0;
/** The newest request that settled, with an answer or a failure. */
let settled = 0;
const firstLoadHooks: Array<() => void> = [];

function notify() {
  for (const listener of [...listeners]) listener();
}

function cancelRetry() {
  if (retryTimer !== null) clearTimeout(retryTimer);
  retryTimer = null;
}

/** Keep `result` unless a newer request already settled, either way. */
function apply(result: ListAppsResult, sequence: number) {
  if (sequence < settled) return;
  settled = sequence;
  cancelRetry();
  retries = 0;
  const first = snapshot.apps === null;
  snapshot = { apps: result.apps, personal: result.personal ?? [], unreadable: result.unreadablePersonal ?? [], status: READY };
  notify();
  if (first) for (const hook of firstLoadHooks.splice(0)) hook();
}

/** The newest read failed: say so, keep what is on screen, try again later. */
function fail(error: unknown, sequence: number) {
  // An older read failing says nothing while a newer one is out or settled.
  if (sequence !== latestRead || sequence < settled) return;
  // From here an older answer still on its way is stale: it must not turn
  // this failure back into "ready" or cancel the retry below.
  settled = sequence;
  const message = friendlyError(error, "Couldn't load your apps.");
  snapshot = { ...snapshot, status: { kind: "failed", message, stale: snapshot.apps !== null } };
  notify();
  cancelRetry();
  const wait = RETRY_DELAYS_MS[retries];
  if (wait === undefined) return;
  retries += 1;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void loadApps();
  }, wait);
}

/** Read the list now. A failure keeps the last list and is retried. */
export function loadApps(): Promise<void> {
  const sequence = ++requested;
  latestRead = sequence;
  return bridgeApi.listApps().then(result => apply(result, sequence), error => fail(error, sequence));
}

/** The person asked to try again: read at once, with a fresh set of retries. */
export function retryApps(): Promise<void> {
  cancelRetry();
  retries = 0;
  return loadApps();
}

/** Read the list once the current burst of hints settles. */
export function scheduleLoad() {
  if (timer !== null) return;
  timer = setTimeout(() => {
    timer = null;
    void loadApps();
  }, COALESCE_MS);
}

function start() {
  if (started) return;
  started = true;
  afterFirstLoad(() => { void importLegacyPins(); });
  void loadApps();
  void bridgeApi.onAppsChanged(scheduleLoad).then(off => {
    if (!started) { off(); return; }
    unlisten = off;
  }).catch(() => undefined);
}

export function subscribeApps(listener: () => void): () => void {
  start();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function read(): Snapshot {
  return snapshot;
}

/** Every app core lists, or null before the first answer. */
export function useApps(): readonly AppSummary[] | null {
  return useSyncExternalStore(subscribeApps, read, read).apps;
}

function readPersonal(): readonly PersonalAppEntry[] {
  return snapshot.personal;
}

/** The person's locked apps ("My apps"), newest lock first, on or off. */
export function usePersonalApps(): readonly PersonalAppEntry[] {
  return useSyncExternalStore(subscribeApps, readPersonal, readPersonal);
}

function readUnreadable(): readonly UnreadablePersonalApp[] {
  return snapshot.unreadable;
}

/** Locked apps core could not read, by id and version. */
export function useUnreadablePersonalApps(): readonly UnreadablePersonalApp[] {
  return useSyncExternalStore(subscribeApps, readUnreadable, readUnreadable);
}

function readStatus(): AppsStatus {
  return snapshot.status;
}

/** Whether the list is loading, loaded, or failed (and whether stale). */
export function useAppsStatus(): AppsStatus {
  return useSyncExternalStore(subscribeApps, readStatus, readStatus);
}

/** Run `hook` once, after the first list arrives. */
export function afterFirstLoad(hook: () => void) {
  if (snapshot.apps !== null) hook();
  else firstLoadHooks.push(hook);
}

/** A setter's answer is the new list; apply it at once. Prefer `sendSetter`,
 *  which orders the answer by when the setter was sent. */
export function applyAnswer(result: ListAppsResult) {
  apply(result, ++requested);
}

/** Send a setter and apply its answer in the order it was sent: when two
 *  overlap, the one sent first can never replace the later one's list. A
 *  setter that fails changes nothing here and rejects to its caller. */
export async function sendSetter(send: () => Promise<ListAppsResult>): Promise<void> {
  const sequence = ++requested;
  apply(await send(), sequence);
}

// Slice 1 pins ---------------------------------------------------------------

/** The ids slice 1 stored: strings only, repeats dropped, at most three. */
export function parsePins(raw: string | null): readonly string[] {
  if (!raw) return [];
  let stored: unknown;
  try {
    stored = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(stored)) return [];
  const pins: string[] = [];
  for (const value of stored) {
    if (pins.length === MAX_PINS) break;
    if (typeof value === "string" && !pins.includes(value)) pins.push(value);
  }
  return pins;
}

/** Move slice 1's local pins into core, in order, once. A full sidebar or an
 *  app core refuses only skips that pin; the key goes away first, so the
 *  import never runs twice. */
export async function importLegacyPins(): Promise<void> {
  let raw: string | null = null;
  try {
    if (typeof localStorage === "undefined") return;
    raw = localStorage.getItem(PINS_KEY);
    if (raw === null) return;
    localStorage.removeItem(PINS_KEY);
  } catch {
    return;
  }
  for (const id of parsePins(raw)) {
    try {
      await sendSetter(() => bridgeApi.setAppPinned(id, true));
    } catch {
      // Unknown, off, or the sidebar is full: skip this one.
    }
  }
}

// Views over the list -------------------------------------------------------

const START_APPS = BUILTIN_APPS.filter(app => !app.beta);

/** Built-in apps with a screen that are on, in launcher order. Before the
 *  first answer, the ones a fresh install has on. */
export function enabledApps(apps: readonly AppSummary[] | null): readonly BuiltinApp[] {
  if (!apps) return START_APPS;
  const on = new Set(apps.filter(app => app.enabled).map(app => app.manifest.id));
  return BUILTIN_APPS.filter(app => on.has(app.id));
}

/** Whether one built-in app is on, for a control outside that app. */
export function useAppOn(id: BuiltinApp["id"]): boolean {
  return enabledApps(useApps()).some(app => app.id === id);
}

/** The person's apps that are on, as launcher entries. */
export function enabledPersonal(personal: readonly PersonalAppEntry[] = []): readonly LaunchEntry[] {
  return personalEntries(personal.filter(entry => entry.enabled).map(entry => entry.app));
}

/** Pinned apps that have a screen, built-in and personal, in sidebar order. */
export function pinsOf(apps: readonly AppSummary[] | null, personal: readonly PersonalAppEntry[] = []): readonly AppKey[] {
  if (!apps) return [];
  const ids = new Set(personal.map(entry => entry.app.id));
  const pinned: { key: AppKey; position: number }[] = [];
  for (const app of apps) {
    const key = keyOfCoreId(app.manifest.id, ids);
    if (key && isAppId(key) && app.enabled && app.pinned !== null && app.pinned !== undefined) pinned.push({ key, position: app.pinned });
  }
  for (const entry of personal) {
    if (entry.enabled && entry.pinned !== null && entry.pinned !== undefined) pinned.push({ key: keyOfCoreId(entry.app.id, ids)!, position: entry.pinned });
  }
  return pinned.sort((a, b) => a.position - b.position).map(pin => pin.key);
}

/** Each badge core reported, by app id. */
export function badgesOf(apps: readonly AppSummary[] | null): AppBadges {
  const badges: AppBadges = {};
  for (const app of apps ?? []) {
    if (app.badge && isAppId(app.manifest.id)) badges[app.manifest.id] = { count: app.badge.count };
  }
  return badges;
}

/** Tests only. */
export function resetAppsStore() {
  if (timer !== null) clearTimeout(timer);
  timer = null;
  cancelRetry();
  retries = 0;
  unlisten?.();
  unlisten = null;
  started = false;
  snapshot = EMPTY;
  requested = 0;
  latestRead = 0;
  settled = 0;
  firstLoadHooks.length = 0;
  listeners.clear();
}

/** Tests only: the list as the store holds it. */
export function __snapshotForTests(): readonly AppSummary[] | null {
  return snapshot.apps;
}

/** Tests only: where the list stands, and what core could not read. */
export function __statusForTests(): { status: AppsStatus; unreadable: readonly UnreadablePersonalApp[] } {
  return { status: snapshot.status, unreadable: snapshot.unreadable };
}
