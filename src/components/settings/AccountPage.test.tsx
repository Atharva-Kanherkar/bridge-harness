// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AccountStatus, CloudOwners, SyncDevices, SyncStatus } from "../../protocol/generated/protocol";
import { AccountPage } from "./AccountPage";
import { TELEMETRY_LEVELS, telemetryLine } from "./AccountSync";
import { filterSettingsRows, PAGE_ROWS, SETTINGS_ROWS, SYNC_ROWS } from "./settingsSearch";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const ADA = { id: "user_1", email: "ada@example.com", name: "Ada Lovelace" };

const SYNC_OFF: SyncStatus = {
  available: true,
  syncing: false,
  collections: [
    { collection: "memory", enabled: false, pending: 0 },
    { collection: "settings", enabled: false, pending: 0 },
    { collection: "taste_rule", enabled: false, pending: 0 },
    { collection: "workflow", enabled: false, pending: 0 },
  ],
};
const DEVICES: SyncDevices = {
  devices: [
    { id: "d1", name: "MacBook Pro", platform: "macos", lastSeenAt: new Date().toISOString(), current: true },
    { id: "d2", name: "Mac Studio", platform: "macos", lastSeenAt: new Date(Date.now() - 3 * 3_600_000).toISOString(), current: false },
  ],
};
const OWNERS: CloudOwners = {
  owners: [
    { id: "org:acme", kind: "org", name: "Acme", role: "org_owner" },
    { id: "team:eng", kind: "team", name: "Engineering", role: "team_admin", parentOwnerId: "org:acme" },
    { id: "team:core", kind: "team", name: "Core", role: "member", parentOwnerId: "team:eng" },
  ],
};

/** A host whose status the test moves, the way `account/changed` would. */
function host(initial: AccountStatus, sync: SyncStatus = SYNC_OFF, devices: SyncDevices = DEVICES, owners: CloudOwners = OWNERS) {
  let status = initial;
  let syncState = sync;
  let deviceState = devices;
  let ownerState = owners;
  const account = new Set<() => void>();
  const syncHints = new Set<() => void>();
  const api = {
    accountStatus: vi.fn(async () => status),
    beginAccountSignIn: vi.fn(async () => { status = { state: "signing_in", available: true }; return { authorizationUrl: "https://api.workos.com/user_management/authorize?state=s1" }; }),
    cancelAccountSignIn: vi.fn(async () => (status = { state: "signed_out", available: true })),
    signOutAccount: vi.fn(async () => (status = { state: "signed_out", available: true })),
    onAccountChanged: vi.fn(async (handler: () => void) => { account.add(handler); return () => { account.delete(handler); }; }),
    syncStatus: vi.fn(async () => syncState),
    setSyncCollection: vi.fn(async (collection: string, enabled: boolean) => (syncState = { ...syncState, collections: syncState.collections.map(item => item.collection === collection ? { ...item, enabled } : item) })),
    acknowledgeManagedNotice: vi.fn(async () => (syncState = syncState.managed ? { ...syncState, managed: { ...syncState.managed, acknowledged: true } } : syncState)),
    acknowledgeTelemetryNotice: vi.fn(async () => (syncState = syncState.telemetry ? { ...syncState, telemetry: { ...syncState.telemetry, noticePending: false } } : syncState)),
    listSyncDevices: vi.fn(async () => deviceState),
    revokeSyncDevice: vi.fn(async (id: string) => (deviceState = { devices: deviceState.devices.filter(device => device.id !== id) })),
    listCloudOwners: vi.fn(async () => ownerState),
    leaveCloudOwner: vi.fn(async (ownerId: string) => (ownerState = { owners: ownerState.owners.filter(owner => owner.id !== ownerId && owner.parentOwnerId !== ownerId) })),
    deleteCloudData: vi.fn(async () => (syncState = { ...syncState, collections: syncState.collections.map(item => ({ ...item, enabled: false })) })),
    onSyncChanged: vi.fn(async (handler: () => void) => { syncHints.add(handler); return () => { syncHints.delete(handler); }; }),
  };
  return {
    api,
    move: async (next: AccountStatus) => { status = next; await act(async () => account.forEach(handler => handler())); },
    setSync: (next: SyncStatus) => { syncState = next; },
    hintSync: async () => act(async () => syncHints.forEach(handler => handler())),
    hintAccount: async () => act(async () => account.forEach(handler => handler())),
  };
}

const button = (label: string) => [...document.body.querySelectorAll("button")].find(node => node.textContent?.trim() === label);

async function mount(initial: AccountStatus, openUrl = vi.fn(async () => {}), sync?: SyncStatus, devices?: SyncDevices, owners?: CloudOwners) {
  const fake = host(initial, sync, devices, owners);
  await act(async () => root.render(<AccountPage api={fake.api} openUrl={openUrl} />));
  return { ...fake, openUrl };
}

it("offers sign-in when signed out and says Bridge works without it", async () => {
  await mount({ state: "signed_out", available: true });
  expect(container.textContent).toContain("Sign in to Bridge");
  expect(container.textContent).toContain("Bridge works the same signed out");
  expect(button("Sign in")?.disabled).toBe(false);
  expect(container.querySelector("[role=alert]")).toBeNull();
});

it("opens the system browser, waits with Cancel and a reopen link, then shows who signed in without a restart", async () => {
  const { api, move, openUrl } = await mount({ state: "signed_out", available: true });
  await act(async () => button("Sign in")?.click());
  expect(api.beginAccountSignIn).toHaveBeenCalledTimes(1);
  expect(openUrl).toHaveBeenCalledWith("https://api.workos.com/user_management/authorize?state=s1");
  expect(container.textContent).toContain("Finish signing in in your browser");
  expect(button("Cancel")).toBeTruthy();

  await act(async () => button("Reopen the browser")?.click());
  expect(openUrl).toHaveBeenCalledTimes(2);

  await move({ state: "signed_in", user: ADA, available: true });
  expect(container.textContent).toContain("Ada Lovelace");
  expect(container.textContent).toContain("ada@example.com");
  expect(button("Sign out")).toBeTruthy();
  expect(button("Sign in")).toBeUndefined();
});

it("cancels a sign-in back to signed out", async () => {
  const { api } = await mount({ state: "signing_in", available: true });
  await act(async () => button("Cancel")?.click());
  expect(api.cancelAccountSignIn).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain("Sign in to Bridge");
});

it("signs out", async () => {
  const { api } = await mount({ state: "signed_in", user: ADA, available: true });
  expect(container.textContent).toContain("AL");
  await act(async () => button("Sign out")?.click());
  expect(api.signOutAccount).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain("Sign in to Bridge");
  expect(container.textContent).not.toContain("ada@example.com");
});

it("shows why the last sign-in ended signed out", async () => {
  await mount({ state: "signed_out", available: true, error: "Your Bridge sign-in expired. Sign in again." });
  expect(container.querySelector("[role=alert]")?.textContent).toBe("Your Bridge sign-in expired. Sign in again.");
  expect(button("Sign in")?.disabled).toBe(false);
});

it("shows a failure to start sign-in and stays usable", async () => {
  const { api } = await mount({ state: "signed_out", available: true });
  api.beginAccountSignIn.mockRejectedValueOnce("Bridge could not open a local port for sign-in.");
  await act(async () => button("Sign in")?.click());
  expect(container.querySelector("[role=alert]")?.textContent).toContain("could not open a local port");
  expect(button("Sign in")?.disabled).toBe(false);
});

it("turns sign-in off in a build that cannot sign in", async () => {
  await mount({ state: "signed_out", available: false });
  expect(container.textContent).toContain("Sign-in is not available in this build of Bridge.");
  expect(button("Sign in")?.disabled).toBe(true);
});

it("stops listening when the page closes", async () => {
  const { api, move } = await mount({ state: "signed_out", available: true });
  const reads = api.accountStatus.mock.calls.length;
  act(() => root.unmount());
  await move({ state: "signed_in", user: ADA, available: true });
  expect(api.accountStatus).toHaveBeenCalledTimes(reads);
  root = createRoot(container);
});

it("is found by settings search", () => {
  const rows = [...PAGE_ROWS, ...SETTINGS_ROWS];
  expect(filterSettingsRows("account", rows).map(group => group.page)).toContain("account");
  expect(filterSettingsRows("sign in", rows).map(group => group.page)).toContain("account");
});

const SIGNED_IN: AccountStatus = { state: "signed_in", user: ADA, available: true };
const switchFor = (name: string) => container.querySelector<HTMLElement>(`[role=switch][aria-label="${name}"]`);
const checked = (name: string) => switchFor(name)?.getAttribute("aria-checked");
const GROUPS = ["Sync", "Organizations & teams", "Devices", "Delete my cloud data"];
const hasGroup = (name: string) => [...container.querySelectorAll("h3")].some(node => node.textContent === name);
const allOn = (): SyncStatus => ({ ...SYNC_OFF, collections: SYNC_OFF.collections.map(item => ({ ...item, enabled: true })) });

it("shows none of the sync groups when signed out", async () => {
  await mount({ state: "signed_out", available: true });
  GROUPS.forEach(name => expect(hasGroup(name)).toBe(false));
});

it("shows none of the sync groups when sync is not available", async () => {
  const { api } = await mount(SIGNED_IN, undefined, { available: false, collections: [], syncing: false, reason: "No cloud." });
  expect(api.syncStatus).toHaveBeenCalled();
  GROUPS.forEach(name => expect(hasGroup(name)).toBe(false));
});

it("waits to show a skeleton until sync is available, then shows one while devices load", async () => {
  const fake = host(SIGNED_IN, allOn());
  let releaseStatus = (_: SyncStatus) => {};
  let releaseDevices = (_: SyncDevices) => {};
  fake.api.syncStatus.mockImplementationOnce(() => new Promise<SyncStatus>(resolve => { releaseStatus = resolve; }));
  fake.api.listSyncDevices.mockImplementationOnce(() => new Promise<SyncDevices>(resolve => { releaseDevices = resolve; }));
  await act(async () => root.render(<AccountPage api={fake.api} />));
  expect(container.querySelector("[aria-label='Loading your sync settings']")).toBeNull();
  expect(container.querySelector("[aria-label='Loading your devices']")).toBeNull();
  await act(async () => releaseStatus(allOn()));
  expect(switchFor("Sync settings")).toBeTruthy();
  expect(container.querySelector("[aria-label='Loading your devices']")).toBeTruthy();
  await act(async () => releaseDevices(DEVICES));
  expect(container.querySelector("[aria-label='Loading your devices']")).toBeNull();
  expect(container.textContent).toContain("MacBook Pro");
});

it("shows the sync error with a retry when the first syncStatus fails", async () => {
  const fake = host(SIGNED_IN);
  fake.api.syncStatus.mockRejectedValueOnce("Bridge could not read your sync status.");
  await act(async () => root.render(<AccountPage api={fake.api} />));
  expect(container.querySelector("[role=alert]")?.textContent).toBe("Bridge could not read your sync status.");
  expect(button("Retry")).toBeTruthy();
  await act(async () => button("Retry")?.click());
  expect(switchFor("Sync settings")).toBeTruthy();
  expect(container.querySelector("[role=alert]")).toBeNull();
});

it("does not read devices while every collection is off until asked or a collection turns on", async () => {
  const { api, hintSync, hintAccount } = await mount(SIGNED_IN, undefined, SYNC_OFF);
  expect(api.listSyncDevices).not.toHaveBeenCalled();
  expect(button("Show devices")).toBeTruthy();
  await hintSync();
  await hintAccount();
  expect(api.listSyncDevices).not.toHaveBeenCalled();
  await act(async () => button("Show devices")?.click());
  expect(api.listSyncDevices).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain("MacBook Pro");
});

it("describes each collection and its switch", async () => {
  await mount(SIGNED_IN);
  expect(container.textContent).toContain("About me memory");
  expect(container.textContent).toContain("Approved memories about you and your preferences. Proposals waiting for review stay on this Mac.");
  expect(container.textContent).toContain("Appearance and chat defaults. Provider logins and tokens stay on this Mac.");
  expect(container.textContent).toContain("The rules Bridge learned from your reviews. The findings behind them stay on this Mac.");
  expect(container.textContent).toContain("Workflows");
  expect(container.textContent).toContain("Workflow definitions and triggers. Runs, outputs, and workflows tied to a local project or path stay on this Mac.");
  expect(checked("Sync about me memory")).toBe("false");
  expect(checked("Sync settings")).toBe("false");
  expect(checked("Sync workflows")).toBe("false");
});

it("calls setSyncCollection once on a toggle and shows the answer", async () => {
  const { api } = await mount(SIGNED_IN);
  await act(async () => switchFor("Sync settings")?.click());
  expect(api.setSyncCollection).toHaveBeenCalledTimes(1);
  expect(api.setSyncCollection).toHaveBeenCalledWith("settings", true);
  expect(checked("Sync settings")).toBe("true");
  expect(checked("Sync taste rules")).toBe("false");
  expect(checked("Sync about me memory")).toBe("false");
  expect(checked("Sync workflows")).toBe("false");

  await act(async () => switchFor("Sync about me memory")?.click());
  expect(api.setSyncCollection).toHaveBeenCalledTimes(2);
  expect(api.setSyncCollection).toHaveBeenCalledWith("memory", true);
  expect(checked("Sync about me memory")).toBe("true");

  await act(async () => switchFor("Sync workflows")?.click());
  expect(api.setSyncCollection).toHaveBeenCalledTimes(3);
  expect(api.setSyncCollection).toHaveBeenCalledWith("workflow", true);
  expect(checked("Sync workflows")).toBe("true");
});

it("shows the sentence for a refused toggle and leaves the switch as it was", async () => {
  const { api } = await mount(SIGNED_IN);
  api.setSyncCollection.mockRejectedValueOnce("Sync could not reach Bridge Cloud.");
  await act(async () => switchFor("Sync settings")?.click());
  expect(container.querySelector("[role=alert]")?.textContent).toBe("Sync could not reach Bridge Cloud.");
  expect(checked("Sync settings")).toBe("false");
});

it("shows a collection the managing organization holds off as off, disabled, and says why", async () => {
  const reason = "Set by Acme, which manages this account.";
  const sync: SyncStatus = {
    ...SYNC_OFF,
    collections: [
      { collection: "memory", enabled: false, pending: 0, policyReason: reason },
      { collection: "settings", enabled: true, pending: 0 },
      // A status read before the pass turned the switch off still shows it off.
      { collection: "taste_rule", enabled: true, pending: 0, policyReason: reason },
    ],
  };
  const { api } = await mount(SIGNED_IN, undefined, sync);
  expect(checked("Sync about me memory")).toBe("false");
  expect(checked("Sync taste rules")).toBe("false");
  expect(switchFor("Sync about me memory")?.hasAttribute("disabled") || switchFor("Sync about me memory")?.getAttribute("aria-disabled") === "true").toBe(true);
  expect(container.textContent?.match(/Set by Acme, which manages this account\./g)).toHaveLength(2);
  await act(async () => switchFor("Sync about me memory")?.click());
  expect(api.setSyncCollection).not.toHaveBeenCalled();
  expect(checked("Sync settings")).toBe("true");
  expect(switchFor("Sync settings")?.hasAttribute("disabled")).toBe(false);
});

it("shows a pending count only above zero", async () => {
  const sync: SyncStatus = { ...SYNC_OFF, collections: [{ collection: "settings", enabled: true, pending: 3, lastSyncedAt: new Date().toISOString() }, { collection: "taste_rule", enabled: true, pending: 0 }] };
  await mount(SIGNED_IN, undefined, sync);
  expect(container.textContent).toContain("3 waiting to sync");
  expect(container.textContent?.match(/waiting to sync/g)).toHaveLength(1);
});

it("keeps a row for a collection it has no copy for", async () => {
  await mount(SIGNED_IN, undefined, { ...SYNC_OFF, collections: [{ collection: "snippets", enabled: false, pending: 0 }] });
  expect(container.textContent).toContain("snippets");
  expect(switchFor("Sync snippets")).toBeTruthy();
});

it("says This Mac on the current device and offers no Remove for it", async () => {
  await mount(SIGNED_IN, undefined, allOn());
  expect(container.textContent).toContain("This Mac");
  expect(container.querySelector("[aria-label='Remove MacBook Pro']")).toBeNull();
  expect(container.querySelector("[aria-label='Remove Mac Studio']")).toBeTruthy();
  expect(container.textContent).toContain("macOS");
  expect(container.textContent).toContain("Last seen 3h ago");
});

it("removes a device with one call and drops it from the list", async () => {
  const { api } = await mount(SIGNED_IN, undefined, allOn());
  await act(async () => container.querySelector<HTMLElement>("[aria-label='Remove Mac Studio']")?.click());
  expect(api.revokeSyncDevice).toHaveBeenCalledTimes(1);
  expect(api.revokeSyncDevice).toHaveBeenCalledWith("d2");
  expect(container.textContent).not.toContain("Mac Studio");
  expect(container.textContent).toContain("MacBook Pro");
});

const signIns = (name: string, platform: string, n: number) => Array.from({ length: n }, (_, i) => ({
  id: `${name}-${i}`, name, platform, lastSeenAt: new Date(Date.now() - (i + 1) * 86_400_000).toISOString(), current: false,
}));

it("shows repeated sign-ins as one row, and keeps this Mac apart from others with its name", async () => {
  const devices = { devices: [DEVICES.devices[0], ...signIns("Admin console", "web", 9), ...signIns("MacBook Pro", "macos", 1)] };
  await mount(SIGNED_IN, undefined, allOn(), devices);
  expect(container.textContent?.match(/Admin console/g)).toHaveLength(1);
  expect(container.textContent).toContain("Browser · 9 sign-ins · Last seen 1d ago");
  expect(container.textContent?.match(/MacBook Pro/g)).toHaveLength(2);
  expect(container.querySelectorAll("[aria-label='Remove MacBook Pro']")).toHaveLength(1);
});

it("removes every sign-in of a group", async () => {
  const { api } = await mount(SIGNED_IN, undefined, allOn(), { devices: [DEVICES.devices[0], ...signIns("Admin console", "web", 3)] });
  await act(async () => container.querySelector<HTMLElement>("[aria-label='Remove all 3 Admin console sign-ins']")?.click());
  expect(api.revokeSyncDevice.mock.calls.map(([id]) => id)).toEqual(["Admin console-0", "Admin console-1", "Admin console-2"]);
  expect(container.textContent).not.toContain("Admin console");
});

it("shows what is left when removing a group fails midway", async () => {
  const { api } = await mount(SIGNED_IN, undefined, allOn(), { devices: [DEVICES.devices[0], ...signIns("Admin console", "web", 3)] });
  const revoke = api.revokeSyncDevice.getMockImplementation()!;
  api.revokeSyncDevice.mockImplementationOnce(revoke).mockRejectedValueOnce("Bridge Cloud did not answer.");
  await act(async () => container.querySelector<HTMLElement>("[aria-label='Remove all 3 Admin console sign-ins']")?.click());
  expect(api.revokeSyncDevice).toHaveBeenCalledTimes(2);
  expect(container.querySelector("[aria-label='Remove all 2 Admin console sign-ins']")).toBeTruthy();
});

it("folds a long device list", async () => {
  const names = ["A", "B", "C", "D", "E", "F"].map(letter => `Mac ${letter}`);
  await mount(SIGNED_IN, undefined, allOn(), { devices: [DEVICES.devices[0], ...names.flatMap(name => signIns(name, "macos", 1))] });
  expect(container.textContent).toContain("Mac D");
  expect(container.textContent).not.toContain("Mac E");
  await act(async () => button("Show all 7")?.click());
  expect(container.textContent).toContain("Mac F");
  await act(async () => button("Show fewer")?.click());
  expect(container.textContent).not.toContain("Mac E");
});

it("keeps the Sync group when the device list cannot be read", async () => {
  const fake = host(SIGNED_IN, allOn());
  fake.api.listSyncDevices.mockRejectedValue("The device list is unavailable.");
  await act(async () => root.render(<AccountPage api={fake.api} />));
  expect(switchFor("Sync settings")).toBeTruthy();
  expect(container.textContent).toContain("The device list is unavailable.");
});

const typeWord = async (word: string) => {
  const input = document.body.querySelector<HTMLInputElement>("#delete-cloud-data-word")!;
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => { set.call(input, word); input.dispatchEvent(new Event("input", { bubbles: true })); });
};

it("keeps the delete button disabled until the word is typed", async () => {
  await mount(SIGNED_IN);
  await act(async () => button("Delete cloud data")?.click());
  expect(document.body.querySelector("label[for=delete-cloud-data-word]")?.textContent).toBe("Type delete to confirm");
  expect(button("Delete permanently")?.disabled).toBe(true);
  await typeWord("remove");
  expect(button("Delete permanently")?.disabled).toBe(true);
  await typeWord(" delete ");
  expect(button("Delete permanently")?.disabled).toBe(false);
});

it("deletes cloud data once with the word typed, turns the toggles off and says the Mac was not changed", async () => {
  const { api } = await mount(SIGNED_IN, undefined, allOn());
  expect(checked("Sync settings")).toBe("true");
  await act(async () => button("Delete cloud data")?.click());
  await typeWord("delete");
  await act(async () => button("Delete permanently")?.click());
  expect(api.deleteCloudData).toHaveBeenCalledTimes(1);
  expect(checked("Sync settings")).toBe("false");
  expect(checked("Sync taste rules")).toBe("false");
  expect(container.textContent).toContain("This Mac was not changed.");
  expect(button("Delete permanently")).toBeUndefined();
});

it("keeps the dialog open and the toggles as they were when the delete fails", async () => {
  const { api } = await mount(SIGNED_IN, undefined, allOn());
  api.deleteCloudData.mockRejectedValueOnce("Bridge Cloud could not be reached.");
  await act(async () => button("Delete cloud data")?.click());
  await typeWord("delete");
  await act(async () => button("Delete permanently")?.click());
  expect(document.body.textContent).toContain("Bridge Cloud could not be reached.");
  expect(button("Delete permanently")).toBeTruthy();
  expect(checked("Sync settings")).toBe("true");
  expect(container.textContent).not.toContain("This Mac was not changed.");
});

it("refetches on sync/changed and on account/changed", async () => {
  const { api, hintSync, hintAccount, setSync } = await mount(SIGNED_IN, undefined, allOn());
  const reads = api.syncStatus.mock.calls.length;
  const deviceReads = api.listSyncDevices.mock.calls.length;
  setSync(allOn());
  await hintSync();
  expect(api.syncStatus).toHaveBeenCalledTimes(reads + 1);
  expect(api.listSyncDevices).toHaveBeenCalledTimes(deviceReads + 1);
  expect(checked("Sync settings")).toBe("true");
  await hintAccount();
  expect(api.syncStatus).toHaveBeenCalledTimes(reads + 2);
});

it("drops a late answer to an older read", async () => {
  const { api, hintSync } = await mount(SIGNED_IN);
  const answers: ((status: SyncStatus) => void)[] = [];
  api.syncStatus.mockImplementation(() => new Promise<SyncStatus>(resolve => { answers.push(resolve); }));
  await hintSync();
  await hintSync();
  await act(async () => answers[1](allOn()));
  await act(async () => answers[0](SYNC_OFF));
  expect(checked("Sync settings")).toBe("true");
});

const deferred = <T,>() => {
  let resolve = (_: T) => {};
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
};

it("drops a late toggle reply that a newer status read has outrun", async () => {
  const { api, hintSync, setSync } = await mount(SIGNED_IN);
  const reply = deferred<SyncStatus>();
  api.setSyncCollection.mockImplementationOnce(() => reply.promise);
  await act(async () => switchFor("Sync settings")?.click());
  setSync(allOn());
  await hintSync();
  expect(checked("Sync taste rules")).toBe("true");
  await act(async () => reply.resolve({ ...SYNC_OFF, collections: [{ collection: "settings", enabled: true, pending: 0 }, { collection: "taste_rule", enabled: false, pending: 0 }] }));
  expect(checked("Sync taste rules")).toBe("true");
});

it("keeps an in-flight devices read when a toggle reply lands", async () => {
  const { api, hintSync } = await mount(SIGNED_IN, undefined, allOn());
  const read = deferred<SyncDevices>();
  api.listSyncDevices.mockImplementationOnce(() => read.promise);
  await hintSync();
  await act(async () => switchFor("Sync settings")?.click());
  await act(async () => read.resolve({ devices: DEVICES.devices.slice(0, 1) }));
  expect(container.textContent).not.toContain("Mac Studio");
});

it("keeps an in-flight status read when a revoke reply lands", async () => {
  const { api, hintSync, setSync } = await mount(SIGNED_IN, undefined, allOn());
  const read = deferred<SyncStatus>();
  api.syncStatus.mockImplementationOnce(() => read.promise);
  setSync(allOn());
  await hintSync();
  await act(async () => container.querySelector<HTMLElement>("[aria-label='Remove Mac Studio']")?.click());
  await act(async () => read.resolve(allOn()));
  expect(checked("Sync settings")).toBe("true");
});

it("keeps switch and device Remove pending states independent", async () => {
  const { api } = await mount(SIGNED_IN, undefined, allOn());
  const toggleReply = deferred<SyncStatus>();
  const revokeReply = deferred<SyncDevices>();
  api.setSyncCollection.mockImplementationOnce(() => toggleReply.promise);
  api.revokeSyncDevice.mockImplementationOnce(() => revokeReply.promise);

  await act(async () => switchFor("Sync settings")?.click());
  await act(async () => container.querySelector<HTMLElement>("[aria-label='Remove Mac Studio']")?.click());
  const settingsSwitch = switchFor("Sync settings") as HTMLButtonElement;
  const removeBtn = container.querySelector<HTMLButtonElement>("[aria-label='Remove Mac Studio']")!;
  expect(settingsSwitch.disabled).toBe(true);
  expect(removeBtn.disabled).toBe(true);

  await act(async () => revokeReply.resolve({ devices: DEVICES.devices.slice(0, 1) }));
  expect((switchFor("Sync settings") as HTMLButtonElement).disabled).toBe(true);
  await act(async () => switchFor("Sync settings")?.click());
  expect(api.setSyncCollection).toHaveBeenCalledTimes(1);

  await act(async () => toggleReply.resolve({ ...allOn(), collections: [{ collection: "settings", enabled: false, pending: 0 }, { collection: "taste_rule", enabled: true, pending: 0 }] }));
  expect((switchFor("Sync settings") as HTMLButtonElement).disabled).toBe(false);
  expect(checked("Sync settings")).toBe("false");
});

it("closes the delete dialog and refetches when another person signs in", async () => {
  const { api, move } = await mount(SIGNED_IN, undefined, allOn());
  await act(async () => button("Delete cloud data")?.click());
  await typeWord("delete");
  expect(button("Delete permanently")).toBeTruthy();
  const reads = api.listSyncDevices.mock.calls.length;
  await move({ state: "signed_in", user: { id: "user_2", email: "grace@example.com", name: "Grace Hopper" }, available: true });
  expect(button("Delete permanently")).toBeUndefined();
  expect(api.listSyncDevices.mock.calls.length).toBeGreaterThan(reads);
  expect(api.deleteCloudData).not.toHaveBeenCalled();
});

it("does not read organizations while every collection is off until asked, then shows roles and parent teams", async () => {
  const { api, hintSync, hintAccount } = await mount(SIGNED_IN, undefined, SYNC_OFF);
  expect(api.listCloudOwners).not.toHaveBeenCalled();
  expect(button("Show organizations")).toBeTruthy();
  await hintSync();
  await hintAccount();
  expect(api.listCloudOwners).not.toHaveBeenCalled();

  await act(async () => button("Show organizations")?.click());
  expect(api.listCloudOwners).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain("Acme");
  expect(container.textContent).toContain("Organization · Owner");
  expect(container.textContent).toContain("Engineering");
  expect(container.textContent).toContain("Team in Acme · Team admin");
  expect(container.textContent).toContain("Core");
  expect(container.textContent).toContain("Team in Engineering · Member");
});

it("leaves a team after confirmation and removes it from the list", async () => {
  const { api } = await mount(SIGNED_IN, undefined, allOn());
  expect(container.textContent).toContain("Core");
  await act(async () => container.querySelector<HTMLElement>("[aria-label='Leave Core']")?.click());
  expect(document.body.textContent).toContain("Leave Core?");
  expect(document.body.textContent).toContain("Shared rules from this team will be removed from this Mac.");

  await act(async () => button("Leave team")?.click());
  expect(api.leaveCloudOwner).toHaveBeenCalledTimes(1);
  expect(api.leaveCloudOwner).toHaveBeenCalledWith("team:core");
  expect(container.textContent).not.toContain("Team in Engineering · Member");
  expect(container.textContent).toContain("Left Core. Shared rules from Core were removed from this Mac.");
  expect(button("Leave team")).toBeUndefined();
});

it("keeps the leave dialog open and shows an alert when leaving is refused", async () => {
  const { api } = await mount(SIGNED_IN, undefined, allOn());
  api.leaveCloudOwner.mockRejectedValueOnce("You are the last owner of Acme.");
  await act(async () => container.querySelector<HTMLElement>("[aria-label='Leave Acme']")?.click());
  await act(async () => button("Leave organization")?.click());
  expect(document.body.querySelector("[role=alert]")?.textContent).toContain("last owner of Acme");
  expect(button("Leave organization")).toBeTruthy();
  expect(container.textContent).toContain("Acme");
});

it("tells a managed person once, in plain words, what their company can and cannot see", async () => {
  const managed: SyncStatus = { ...SYNC_OFF, managed: { organizationName: "Acme", acknowledged: false } };
  const { api } = await mount(SIGNED_IN, undefined, managed);
  const notice = container.querySelector("[role=region][aria-label='Acme manages this account']");
  expect(notice?.textContent).toContain("Acme manages the cloud copy of this Bridge account.");
  expect(notice?.textContent).toContain("Acme can see its teams, its organization rules, and who belongs to them. It cannot see your own memories, settings, taste rules, or workflows.");
  expect(notice?.textContent).toContain("If you leave Acme, Bridge Cloud deletes its copy of your own records.");
  expect(container.textContent).toContain("Sync is paused until you read this.");

  await act(async () => button("Got it")?.click());
  expect(api.acknowledgeManagedNotice).toHaveBeenCalledTimes(1);
  expect(container.querySelector("[role=region][aria-label='Acme manages this account']")).toBeNull();
  expect(button("Got it")).toBeUndefined();
  expect(container.textContent).toContain("Managed by Acme");
  expect(container.textContent).toContain("Acme manages this account's cloud copy. It cannot see your own records.");
  expect(container.textContent).not.toContain("Sync is paused");
});

it("shows nothing about a company when nobody manages the account", async () => {
  await mount(SIGNED_IN, undefined, SYNC_OFF);
  expect(container.textContent).not.toContain("Managed");
  expect(button("Got it")).toBeUndefined();
});

it("keeps the managed notice and says so when saving that it was read fails", async () => {
  const managed: SyncStatus = { ...SYNC_OFF, managed: { organizationName: "Acme", acknowledged: false } };
  const { api } = await mount(SIGNED_IN, undefined, managed);
  api.acknowledgeManagedNotice.mockRejectedValueOnce("Sign in to Bridge to sync.");
  await act(async () => button("Got it")?.click());
  expect(container.querySelector("[role=alert]")?.textContent).toContain("Sign in to Bridge to sync.");
  expect(button("Got it")).toBeTruthy();
});

it("is found by settings search for sync, organizations, devices and delete cloud data", () => {
  const rows = [...PAGE_ROWS, ...SETTINGS_ROWS, ...SYNC_ROWS];
  for (const query of ["sync", "organizations", "teams", "devices", "delete cloud data"]) {
    expect(filterSettingsRows(query, rows).map(group => group.page), query).toContain("account");
  }
  const ids = SYNC_ROWS.map(row => row.id);
  expect(ids).toEqual(expect.arrayContaining(["account-sync", "account-organizations", "account-devices", "account-delete-cloud-data"]));
});

// ------------------------------------------------- agent telemetry (TD1)

const recording = (level: number, repositories?: string[] | null, noticePending = false): SyncStatus => ({
  ...SYNC_OFF,
  managed: { organizationName: "Acme", acknowledged: true },
  telemetry: { organizationName: "Acme", level, ...(repositories === undefined ? {} : { repositories }), noticePending },
});

const telemetryRow = () => [...container.querySelectorAll("div, li, section")]
  .find(node => node.textContent?.startsWith("What your organization records"));

it("says in one line what the company records, and where", async () => {
  expect(telemetryLine({ organizationName: "Acme", level: 0, noticePending: false })).toBe("Acme does not record your agent work.");
  expect(telemetryLine({ organizationName: "Acme", level: 3, noticePending: false })).toBe("Acme records: Usage, Activity, Prompts");
  expect(telemetryLine({ organizationName: "Acme", level: 3, repositories: ["acme/*", "acme-labs/*"], noticePending: false }))
    .toBe("Acme records: Usage everywhere; Activity, Prompts in acme/*, acme-labs/*");
  expect(telemetryLine({ organizationName: "Acme", level: 4, repositories: [], noticePending: false })).toBe("Acme records: Usage");
  expect(telemetryLine({ organizationName: "Acme", level: 1, repositories: ["acme/*"], noticePending: false })).toBe("Acme records: Usage");

  await mount(SIGNED_IN, undefined, recording(3, ["acme/*"]));
  expect(container.textContent).toContain("Agent telemetry");
  expect(container.textContent).toContain("Set by Acme.");
  expect(telemetryRow()?.textContent).toContain("Acme records: Usage everywhere; Activity, Prompts in acme/*");
});

it("lists what each recorded level includes on request", async () => {
  await mount(SIGNED_IN, undefined, recording(2));
  expect(container.querySelector("[aria-label='What is recorded']")).toBeNull();
  await act(async () => button("See what is recorded")?.click());
  const items = [...container.querySelectorAll("[aria-label='What is recorded'] li")].map(item => item.textContent);
  expect(items).toEqual([`Usage: ${TELEMETRY_LEVELS[0]?.records}`, `Activity: ${TELEMETRY_LEVELS[1]?.records}`]);
  await act(async () => button("Hide")?.click());
  expect(container.querySelector("[aria-label='What is recorded']")).toBeNull();
});

it("offers nothing to see when the company records nothing", async () => {
  await mount(SIGNED_IN, undefined, recording(0));
  expect(telemetryRow()?.textContent).toContain("Acme does not record your agent work.");
  expect(button("See what is recorded")).toBeUndefined();
  expect(container.querySelector("[aria-label='Acme now records more of your agent work']")).toBeNull();
});

it("tells a person once when the company records more, until they read it", async () => {
  const { api } = await mount(SIGNED_IN, undefined, recording(3, null, true));
  const notice = container.querySelector("[role=region][aria-label='Acme now records more of your agent work']");
  expect(notice?.textContent).toContain("Acme now records more of your agent work");
  expect([...notice!.querySelectorAll("li")].map(item => item.textContent?.split(":")[0])).toEqual(["Usage", "Activity", "Prompts"]);
  await act(async () => button("Got it")?.click());
  expect(api.acknowledgeTelemetryNotice).toHaveBeenCalledTimes(1);
  expect(api.acknowledgeManagedNotice).not.toHaveBeenCalled();
  expect(container.querySelector("[aria-label='Acme now records more of your agent work']")).toBeNull();
  expect(telemetryRow()?.textContent).toContain("Acme records: Usage, Activity, Prompts");
});

it("keeps the telemetry notice and says so when saving that it was read fails", async () => {
  const { api } = await mount(SIGNED_IN, undefined, recording(1, null, true));
  api.acknowledgeTelemetryNotice.mockRejectedValueOnce("Sign in to Bridge to sync.");
  await act(async () => button("Got it")?.click());
  expect(container.querySelector("[role=alert]")?.textContent).toContain("Sign in to Bridge to sync.");
  expect(container.querySelector("[aria-label='Acme now records more of your agent work']")).not.toBeNull();
});

it("shows no telemetry for an account no company records", async () => {
  await mount(SIGNED_IN, undefined, SYNC_OFF);
  expect(container.textContent).not.toContain("Agent telemetry");
});

it("draws the telemetry group with theme tokens only, the same in light and dark", async () => {
  const classes = () => [...container.querySelectorAll("[aria-label='Acme now records more of your agent work'], [aria-label='Acme now records more of your agent work'] *")]
    .map(node => node.getAttribute("class") ?? "").join(" ");
  await mount(SIGNED_IN, undefined, recording(4, null, true));
  const light = classes();
  expect(light).toContain("text-muted-foreground");
  await act(async () => root.unmount());
  root = createRoot(container);
  document.documentElement.classList.add("dark");
  try {
    await mount(SIGNED_IN, undefined, recording(4, null, true));
    expect(classes()).toBe(light);
    expect(light).not.toMatch(/(bg|text|border)-(white|black|gray|zinc|slate|neutral)|#[0-9a-f]{3,6}/i);
  } finally {
    document.documentElement.classList.remove("dark");
  }
});
