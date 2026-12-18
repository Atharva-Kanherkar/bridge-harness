import { useSyncExternalStore } from "react";
import { bridgeApi } from "../api";
import { friendlyError } from "../errors";
import type { AppSummary, ListAppsResult, PersonalAppEntry, UnreadablePersonalApp } from "../protocol/generated/protocol";
import { BUILTIN_APPS, keyOfCoreId, personalEntries, type AppBadges, type AppKey, type BuiltinApp, type LaunchEntry, isAppId } from "./registry";

export const COALESCE_MS = 250;
export const RETRY_DELAYS_MS = [1000, 2000, 4000] as const;
export const PINS_KEY = "bridge.apps.pins.v1";
export const MAX_PINS = 3;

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
let requested = 0;
let latestRead = 0;
let settled = 0;
const firstLoadHooks: Array<() => void> = [];

function notify() {
  for (const listener of [...listeners]) listener();
}

function cancelRetry() {
  if (retryTimer !== null) clearTimeout(retryTimer);
  retryTimer = null;
}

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

function fail(error: unknown, sequence: number) {
  if (sequence !== latestRead || sequence < settled) return;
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

export function loadApps(): Promise<void> {
  const sequence = ++requested;
  latestRead = sequence;
  return bridgeApi.listApps().then(result => apply(result, sequence), error => fail(error, sequence));
}

export function retryApps(): Promise<void> {
  cancelRetry();
  retries = 0;
  return loadApps();
}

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

export function useApps(): readonly AppSummary[] | null {
  return useSyncExternalStore(subscribeApps, read, read).apps;
}

function readPersonal(): readonly PersonalAppEntry[] {
  return snapshot.personal;
}

export function usePersonalApps(): readonly PersonalAppEntry[] {
  return useSyncExternalStore(subscribeApps, readPersonal, readPersonal);
}

function readUnreadable(): readonly UnreadablePersonalApp[] {
  return snapshot.unreadable;
}

export function useUnreadablePersonalApps(): readonly UnreadablePersonalApp[] {
  return useSyncExternalStore(subscribeApps, readUnreadable, readUnreadable);
}

function readStatus(): AppsStatus {
  return snapshot.status;
}

export function useAppsStatus(): AppsStatus {
  return useSyncExternalStore(subscribeApps, readStatus, readStatus);
}

export function afterFirstLoad(hook: () => void) {
  if (snapshot.apps !== null) hook();
  else firstLoadHooks.push(hook);
}

export function applyAnswer(result: ListAppsResult) {
  apply(result, ++requested);
}

export async function sendSetter(send: () => Promise<ListAppsResult>): Promise<void> {
  const sequence = ++requested;
  apply(await send(), sequence);
}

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
    }
  }
}

export function enabledApps(apps: readonly AppSummary[] | null): readonly BuiltinApp[] {
  if (!apps) return BUILTIN_APPS;
  const on = new Set(apps.filter(app => app.enabled).map(app => app.manifest.id));
  return BUILTIN_APPS.filter(app => on.has(app.id));
}

export function enabledPersonal(personal: readonly PersonalAppEntry[] = []): readonly LaunchEntry[] {
  return personalEntries(personal.filter(entry => entry.enabled).map(entry => entry.app));
}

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

export function badgesOf(apps: readonly AppSummary[] | null): AppBadges {
  const badges: AppBadges = {};
  for (const app of apps ?? []) {
    if (app.badge && isAppId(app.manifest.id)) badges[app.manifest.id] = { count: app.badge.count };
  }
  return badges;
}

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

export function __snapshotForTests(): readonly AppSummary[] | null {
  return snapshot.apps;
}

export function __statusForTests(): { status: AppsStatus; unreadable: readonly UnreadablePersonalApp[] } {
  return { status: snapshot.status, unreadable: snapshot.unreadable };
}
