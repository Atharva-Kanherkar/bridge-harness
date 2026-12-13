// Bridge Cloud sync outside the desktop app (the dev server, component tests):
// five collections, three devices, and switches that stick. Sync is available
// only while the mock account is signed in.
import { mockAccountStatus } from "./accountMock";
import type { CloudOwner, CloudOwners, ShareTasteRuleResult, SyncDevice, SyncDevices, SyncManagedNotice, SyncStatus, SyncTelemetry } from "./protocol/generated/protocol";

const signedOut = () => mockAccountStatus().state !== "signed_in";
const UNAVAILABLE = "Sign in to Bridge to sync.";

const COLLECTIONS = ["memory", "notes", "settings", "taste_rule", "workflow"];

function freshDevices(): SyncDevice[] {
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  return [
    { id: "device_this", name: "MacBook Pro", platform: "macos", lastSeenAt: ago(60_000), current: true },
    { id: "device_studio", name: "Mac Studio", platform: "macos", lastSeenAt: ago(3 * 3_600_000), current: false },
    { id: "device_mini", name: "Mac mini", platform: "macos", lastSeenAt: ago(2 * 86_400_000), current: false },
  ];
}

function freshOwners(): CloudOwner[] {
  return [
    { id: "own_org_acme", kind: "org", name: "Acme", orgId: "org_acme", role: "org_admin" },
    { id: "own_team_eng", kind: "team", name: "Engineering", orgId: "org_acme", parentOwnerId: "own_org_acme", role: "team_admin" },
    { id: "own_team_platform", kind: "team", name: "Platform", orgId: "org_acme", parentOwnerId: "own_team_eng", role: "member" },
  ];
}

let enabled = new Set<string>();
let devices = freshDevices();
let owners = freshOwners();
// No company manages the mock account unless a test or demo says so.
let managed: SyncManagedNotice | undefined;
// What the managing company records of the mock account's agent work.
let telemetry: SyncTelemetry | undefined;
const listeners = new Set<() => void>();

function changed() {
  listeners.forEach(listener => listener());
}

export function mockSyncStatus(): SyncStatus {
  if (mockAccountStatus().state !== "signed_in") {
    return { available: false, collections: [], syncing: false, reason: UNAVAILABLE };
  }
  return {
    available: true,
    syncing: false,
    ...(managed ? { managed: { ...managed } } : {}),
    ...(telemetry ? { telemetry: { ...telemetry } } : {}),
    collections: COLLECTIONS.map(collection => ({
      collection,
      enabled: enabled.has(collection),
      pending: 0,
      lastSyncedAt: enabled.has(collection) ? new Date().toISOString() : null,
    })),
  };
}

export function mockSetSyncCollection(collection: string, on: boolean): SyncStatus {
  if (signedOut()) throw UNAVAILABLE;
  if (on) enabled.add(collection); else enabled.delete(collection);
  changed();
  return mockSyncStatus();
}

/** Mark the mock account as managed by `organizationName`, or not. */
export function mockSetManaged(organizationName: string | null): void {
  managed = organizationName ? { organizationName, acknowledged: false } : undefined;
  changed();
}

/** Say what the managing company records, or nothing. A rise asks to be read. */
export function mockSetTelemetry(next: Omit<SyncTelemetry, "noticePending"> | null): void {
  telemetry = next ? { ...next, noticePending: next.level > (telemetry && !telemetry.noticePending ? telemetry.level : 0) } : undefined;
  changed();
}

export function mockAcknowledgeTelemetryNotice(): SyncStatus {
  if (signedOut()) throw UNAVAILABLE;
  if (telemetry?.noticePending) {
    telemetry = { ...telemetry, noticePending: false };
    changed();
  }
  return mockSyncStatus();
}

export function mockAcknowledgeManagedNotice(): SyncStatus {
  if (signedOut()) throw UNAVAILABLE;
  if (managed && !managed.acknowledged) {
    managed = { ...managed, acknowledged: true };
    changed();
  }
  return mockSyncStatus();
}

export function mockListSyncDevices(): SyncDevices {
  if (signedOut()) throw UNAVAILABLE;
  return { devices: devices.map(device => ({ ...device })) };
}

export function mockRevokeSyncDevice(deviceId: string): SyncDevices {
  if (signedOut()) throw UNAVAILABLE;
  if (devices.some(device => device.id === deviceId && device.current)) {
    throw "This Mac cannot be removed from itself. Sign out instead.";
  }
  devices = devices.filter(device => device.id !== deviceId);
  changed();
  return mockListSyncDevices();
}

export function mockDeleteCloudData(): SyncStatus {
  if (signedOut()) throw UNAVAILABLE;
  enabled = new Set();
  changed();
  return mockSyncStatus();
}

export function mockListCloudOwners(): CloudOwners {
  if (signedOut()) throw UNAVAILABLE;
  return { owners: owners.map(owner => ({ ...owner })) };
}

export function mockLeaveCloudOwner(ownerId: string): CloudOwners {
  if (signedOut()) throw UNAVAILABLE;
  const target = owners.find(owner => owner.id === ownerId);
  if (!target) throw "You are not a member of that organization or team.";
  if (target.kind === "org") {
    owners = owners.filter(owner => owner.id !== ownerId && owner.orgId !== target.orgId);
  } else {
    owners = owners.filter(owner => owner.id !== ownerId);
  }
  changed();
  return mockListCloudOwners();
}

export function mockShareTasteRule(recordId: string, teamOwnerId: string): ShareTasteRuleResult {
  if (signedOut()) throw UNAVAILABLE;
  const team = owners.find(owner => owner.id === teamOwnerId && owner.kind === "team");
  if (!team) throw "Choose a team you belong to before sharing.";
  changed();
  return { recordId: `shared_${recordId}`, teamOwnerId: team.id, teamName: team.name };
}

export function onMockSyncChanged(handler: () => void): () => void {
  listeners.add(handler);
  return () => { listeners.delete(handler); };
}
