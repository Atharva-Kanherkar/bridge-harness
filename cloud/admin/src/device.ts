/**
 * The console signs in to Bridge Cloud as a device of its own (`platform:
 * "web"`), so the audit log says an action came from the console and the
 * person can end the session from their device list. The id is not a secret;
 * it lives in `sessionStorage` so a reload in the same tab stays one device,
 * and it belongs to one signed-in user: another user in the tab gets a new one
 * (the API refuses a device id that is someone else's).
 */
export const DEVICE_KEY = "bridge-admin-device";
const DEVICE = /^web_[0-9a-f]{24}$/;

function stored(storage: Storage): { user: string; id: string } | null {
  try {
    const value = JSON.parse(storage.getItem(DEVICE_KEY) ?? "null") as { user?: unknown; id?: unknown } | null;
    if (value && typeof value.user === "string" && typeof value.id === "string" && DEVICE.test(value.id)) {
      return { user: value.user, id: value.id };
    }
  } catch {
    // Not ours: replaced below.
  }
  return null;
}

export function deviceId(user: string, storage: Storage = sessionStorage): string {
  const existing = stored(storage);
  if (existing && existing.user === user) return existing.id;
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  const id = `web_${[...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  storage.setItem(DEVICE_KEY, JSON.stringify({ user, id }));
  return id;
}

export function forgetDevice(storage: Storage = sessionStorage): void {
  storage.removeItem(DEVICE_KEY);
}
