/** Whether a URL belongs to the system browser or mail app: http, https or mailto. */
const EXTERNAL_SCHEME = /^(https?|mailto):/i;

export function isExternalUrl(url: string): boolean {
  return EXTERNAL_SCHEME.test(url.trim());
}

/** Whether a URL names this computer: a dev server someone is running here. */
export function isLocalUrl(url: string): boolean {
  try {
    const { hostname } = new URL(url);
    return hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "[::1]" || hostname === "0.0.0.0" || /^127(?:\.\d{1,3}){3}$/.test(hostname);
  } catch { return false; }
}

/** Whether text is a complete http or https address, with a host and a port that can exist. */
export function isWebUrl(text: string): boolean {
  try { return /^https?:$/.test(new URL(text).protocol); }
  catch { return false; }
}
