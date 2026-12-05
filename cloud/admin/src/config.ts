/** What the Worker writes into each page (`cloud/src/console.ts`). */
export interface ConsoleConfig {
  /** The API's origin: the only place the access token goes. */
  api: string;
  /** The WorkOS client the desktop app uses too. */
  clientId: string;
  /** The WorkOS API base: the only place the code and refresh token go. */
  workos: string;
  /** This page's own origin, for the redirect and sign-out return. */
  origin: string;
}

const originOf = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.origin === value ? url.origin : null;
  } catch {
    return null;
  }
};

export function readConfig(doc: Document = document, origin = window.location.origin): ConsoleConfig | null {
  const raw = doc.querySelector('meta[name="bridge-console"]')?.getAttribute("content");
  if (!raw) return null;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
  const api = originOf(parsed.api);
  const workos = originOf(parsed.workos);
  const clientId = typeof parsed.client_id === "string" && parsed.client_id ? parsed.client_id : null;
  if (!api || !workos || !clientId) return null;
  return { api, clientId, workos, origin };
}
