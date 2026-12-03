// Bridge Cloud sync outside the desktop app (the dev server, component tests):
// four collections, three devices, and switches that stick. Sync is available
// only while the mock account is signed in.
import { mockAccountStatus } from "./accountMock";
import type { SyncDevice, SyncDevices, SyncStatus } from "./protocol/generated/protocol";

const signedOut = () => mockAccountStatus().state !== "signed_in";
const UNAVAILABLE = "Sign in to Bridge to sync.";

const COLLECTIONS = ["memory", "settings", "taste_rule", "workflow"];

function freshDevices(): SyncDevice[] {
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  return [
    { id: "device_this", name: "MacBook Pro", platform: "macos", lastSeenAt: ago(60_000), current: true },
    { id: "device_studio", name: "Mac Studio", platform: "macos", lastSeenAt: ago(3 * 3_600_000), current: false },
    { id: "device_mini", name: "Mac mini", platform: "macos", lastSeenAt: ago(2 * 86_400_000), current: false },
  ];
}

let enabled = new Set<string>();
let devices = freshDevices();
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

export function onMockSyncChanged(handler: () => void): () => void {
  listeners.add(handler);
  return () => { listeners.delete(handler); };
}
