// The phone link outside the desktop app (the dev server, component tests):
// off at first, a listener that binds a second after it is turned on (the
// save answers before the bind, as bridged's does), and a pairing code that
// pairs a phone a few seconds after it is shown.
import { fakeQr } from "./companionMock";
import type { PhoneDevice, PhoneLinkSettings, PhoneLinkStatus, PhoneOffer } from "./protocol/generated/protocol";

const PORT = 4319;
let settings: PhoneLinkSettings = { enabled: false, port: PORT };
let devices: PhoneDevice[] = [];
let pairingTimer: ReturnType<typeof setTimeout> | undefined;
let pendingDeviceId: string | undefined;
/** When the listener "binds" after being turned on. */
let boundAt: number | undefined;
const BIND_DELAY_MS = 1_000;

export function mockPhoneLinkStatus(): PhoneLinkStatus {
  const listening = settings.enabled && boundAt !== undefined && Date.now() >= boundAt;
  return {
    settings,
    listening,
    ...(listening ? { port: PORT } : {}),
    endpoints: listening ? [`ws://192.168.1.24:${PORT}`, `ws://mac-studio.local:${PORT}`] : [],
    devices: [...devices],
  };
}

export function mockSavePhoneLinkSettings(next: PhoneLinkSettings): PhoneLinkStatus {
  if (next.port !== 0 && next.port < 1024) throw "Pick a port from 1024 to 65535, or 0 to let Bridge choose one.";
  if (next.enabled && !settings.enabled) boundAt = Date.now() + BIND_DELAY_MS;
  if (!next.enabled) boundAt = undefined;
  settings = { ...next };
  return mockPhoneLinkStatus();
}

export function mockCreatePhoneOffer(): PhoneOffer {
  if (!settings.enabled) throw "Turn on \"Control from your iPhone\" first.";
  if (!mockPhoneLinkStatus().listening) throw "Bridge is not listening for phones yet. Try again in a moment.";
  if (pairingTimer) clearTimeout(pairingTimer);
  const deviceId = `ph_mock_${devices.length + 1}`;
  pendingDeviceId = deviceId;
  pairingTimer = setTimeout(() => {
    pendingDeviceId = undefined;
    const now = new Date().toISOString();
    devices = [{ deviceId, name: "iPhone", pairedAt: now, lastSeenAt: now, connected: true }, ...devices];
  }, 6_000);
  return {
    link: "bridge-companion://pair?code=mock",
    qr: fakeQr(),
    expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    deviceId,
  };
}

export function mockCancelPhoneOffer(deviceId: string): PhoneLinkStatus {
  if (pairingTimer && pendingDeviceId === deviceId) {
    clearTimeout(pairingTimer);
    pairingTimer = undefined;
    pendingDeviceId = undefined;
  }
  return mockPhoneLinkStatus();
}

export function mockRenamePhoneDevice(deviceId: string, name: string): PhoneLinkStatus {
  const trimmed = name.trim();
  if (!trimmed) throw "Give the phone a name.";
  if (!devices.some(device => device.deviceId === deviceId)) throw "That phone is no longer paired with this Mac.";
  devices = devices.map(device => (device.deviceId === deviceId ? { ...device, name: trimmed.slice(0, 64) } : device));
  return mockPhoneLinkStatus();
}

export function mockRevokePhoneDevice(deviceId: string): PhoneLinkStatus {
  if (!devices.some(device => device.deviceId === deviceId)) throw "That phone is no longer paired with this Mac.";
  devices = devices.filter(device => device.deviceId !== deviceId);
  return mockPhoneLinkStatus();
}

export function mockResetPhoneLink(): PhoneLinkStatus {
  if (pairingTimer) clearTimeout(pairingTimer);
  devices = [];
  return mockPhoneLinkStatus();
}
