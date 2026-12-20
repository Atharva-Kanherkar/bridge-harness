export const SECURITY_HEADERS: Record<string, string> = {
  "referrer-policy": "same-origin",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "x-robots-tag": "noindex, nofollow, noarchive",
};

export const VIEWER_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; " +
  "connect-src 'self'; worker-src 'self' blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export function sandboxOrigin(value: string | undefined): string | null {
  if (!value) return null;
  return /^https:\/\/[a-z0-9.-]+(:\d{1,5})?$/.test(value) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/.test(value) ? value : null;
}

export function viewerCsp(sandbox: string | null, base: string = VIEWER_CSP): string {
  return sandbox ? base.replace("base-uri 'none'", `frame-src ${sandbox}; base-uri 'none'`) : base;
}

export const EMBED_CSP = VIEWER_CSP.replace("frame-ancestors 'none'", "frame-ancestors *");

export const INVITE_CSP = VIEWER_CSP.replace("form-action 'none'", "form-action 'self'");

export const DATA_CSP = "default-src 'none'; frame-ancestors 'none'";

export const ASSET_CSP = "default-src 'none'; sandbox; frame-ancestors 'none'";

export const PUBLIC_CACHE = "public, max-age=0, s-maxage=30, must-revalidate, no-transform";
export const PUBLIC_MISS_CACHE = "public, max-age=0, s-maxage=5";
export const PRIVATE_CACHE = "private, no-store, no-transform";

export function withHeaders(response: Response, headers: Record<string, string>): Response {
  const out = new Response(response.body, response);
  for (const [name, value] of Object.entries(headers)) out.headers.set(name, value);
  return out;
}

export function publicNotFound(): Response {
  return new Response("Not found", {
    status: 404,
    headers: { ...SECURITY_HEADERS, "content-type": "text/plain; charset=utf-8", "cache-control": PUBLIC_MISS_CACHE, "content-security-policy": DATA_CSP },
  });
}

export function logRequest(entry: Record<string, unknown>): void {
  console.log(JSON.stringify({ event: "request", ...entry }));
}
