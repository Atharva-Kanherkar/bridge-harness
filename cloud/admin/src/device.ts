/**
 * The console signs in to Bridge Cloud as a device of its own (`platform:
 * "web"`), so the audit log says an action came from the console and the
 * person can end the session from their device list. The id is not a secret;
 * it lives in `sessionStorage` so a reload in the same tab stays one device.
 */
export const DEVICE_KEY = "bridge-admin-device";
const DEVICE = /^web_[0-9a-f]{24}$/;

export function deviceId(storage: Storage = sessionStorage): string {
  const existing = storage.getItem(DEVICE_KEY);
  if (existing && DEVICE.test(existing)) return existing;
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  const id = `web_${[...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  storage.setItem(DEVICE_KEY, id);
  return id;
}

export function forgetDevice(storage: Storage = sessionStorage): void {
  storage.removeItem(DEVICE_KEY);
}
