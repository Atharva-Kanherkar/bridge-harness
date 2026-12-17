// Paired iPhones outside the desktop app (the dev server, component tests):
// one phone, switches that stick, and a pairing code that "connects" a second
// phone a few seconds after it is shown. Available only while the mock
// account is signed in, as in the app.
import { mockAccountStatus } from "./accountMock";
import type { Companion, CompanionList, CompanionPairing, CompanionSettings, CompanionTestResult } from "./protocol/generated/protocol";

const UNAVAILABLE = "Sign in to Bridge to connect your iPhone.";
const DEFAULT_SETTINGS: CompanionSettings = { notifications: true, limits: true, notifyKinds: ["needs_you", "posted", "failed", "finished", "escalation"] };

let settings: CompanionSettings = { ...DEFAULT_SETTINGS, notifyKinds: [...DEFAULT_SETTINGS.notifyKinds] };
let companions: Companion[] = [
  { id: "cmp_mock_atlas", name: "iPhone", platform: "ios", model: "iPhone17,1", appVersion: "1.0", pairedAt: new Date(Date.now() - 2 * 86_400_000).toISOString(), lastSeenAt: new Date(Date.now() - 600_000).toISOString(), notifications: true, liveActivity: true },
];
let pairingTimer: ReturnType<typeof setTimeout> | undefined;

const signedOut = () => mockAccountStatus().state !== "signed_in";

export function mockListCompanions(): CompanionList {
  if (signedOut()) return { available: false, reason: UNAVAILABLE, companions: [], settings };
  return { available: true, companions: [...companions], settings };
}

/** A finder pattern in each corner: enough to look like a QR code in the dev server. */
export function fakeQr(size = 25): string[] {
  const finder = (x: number, y: number) => {
    const ring = Math.max(Math.abs(x - 3), Math.abs(y - 3));
    return ring !== 2 && ring <= 3;
  };
  return Array.from({ length: size }, (_, y) => Array.from({ length: size }, (_, x) => {
    if (x < 7 && y < 7) return finder(x, y);
    if (x >= size - 7 && y < 7) return finder(x - (size - 7), y);
    if (x < 7 && y >= size - 7) return finder(x, y - (size - 7));
    return (x * 7 + y * 13 + x * y) % 3 === 0;
  }).map(dark => (dark ? "1" : "0")).join(""));
}

export function mockBeginCompanionPairing(): CompanionPairing {
  if (signedOut()) throw UNAVAILABLE;
  if (pairingTimer) clearTimeout(pairingTimer);
  pairingTimer = setTimeout(() => {
    companions = [{ id: `cmp_mock_${companions.length + 1}`, name: "New iPhone", platform: "ios", model: "iPhone16,2", appVersion: "1.0", pairedAt: new Date().toISOString(), lastSeenAt: new Date().toISOString(), notifications: true, liveActivity: true }, ...companions];
  }, 6_000);
  return {
    url: "bridge-companion://pair?v=1&cloud=https%3A%2F%2Fbridge-cloud.example&hub=mock&code=mock",
    qr: fakeQr(),
    expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
  };
}

export function mockRemoveCompanion(id: string): CompanionList {
  if (signedOut()) throw UNAVAILABLE;
  companions = companions.filter(companion => companion.id !== id);
  return mockListCompanions();
}

export function mockSaveCompanionSettings(next: CompanionSettings): CompanionSettings {
  const order = DEFAULT_SETTINGS.notifyKinds;
  settings = { ...next, notifyKinds: order.filter(kind => next.notifyKinds.includes(kind)) };
  return settings;
}

export function mockSendCompanionTest(): CompanionTestResult {
  if (signedOut()) throw UNAVAILABLE;
  return { companions: companions.length, delivered: companions.length };
}
