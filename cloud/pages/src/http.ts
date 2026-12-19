/** Headers every page response carries, whatever its route. */
export const SECURITY_HEADERS: Record<string, string> = {
  // Never to another site, where a link token in the URL would leak. Same-site
  // requests keep it, so a POST from these pages carries its real `Origin`
  // (under no-referrer the browser sends `Origin: null`, and the CSRF check refuses it).
  "referrer-policy": "same-origin",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "x-robots-tag": "noindex, nofollow, noarchive",
};

/** The viewer page's policy: its own scripts only, nothing inline, no framing. */
export const VIEWER_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; " +
  "connect-src 'self'; worker-src 'self' blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/**
 * The interactive blocks' host (A9), from `SANDBOX_ORIGIN`: an `https`
 * origin on another site, or a local one in development. Anything else is
 * treated as unset, so the blocks stay off rather than framing a wrong host.
 */
export function sandboxOrigin(value: string | undefined): string | null {
  if (!value) return null;
  return /^https:\/\/[a-z0-9.-]+(:\d{1,5})?$/.test(value) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/.test(value) ? value : null;
}

/** The viewer's policy, letting it frame the sandbox host when there is one and nothing otherwise. */
export function viewerCsp(sandbox: string | null, base: string = VIEWER_CSP): string {
  return sandbox ? base.replace("base-uri 'none'", `frame-src ${sandbox}; base-uri 'none'`) : base;
}

/** The public embed (`/p/<token>/embed`, A10): the viewer's policy, framable by any site. */
export const EMBED_CSP = VIEWER_CSP.replace("frame-ancestors 'none'", "frame-ancestors *");

/** The invite page: the viewer's CSP, except that its one form may post back to this site. */
export const INVITE_CSP = VIEWER_CSP.replace("form-action 'none'", "form-action 'self'");

/** For JSON and other non-HTML answers. */
export const DATA_CSP = "default-src 'none'; frame-ancestors 'none'";

/** An uploaded file: never runs anything, even an SVG opened directly. */
export const ASSET_CSP = "default-src 'none'; sandbox; frame-ancestors 'none'";

// `no-transform` keeps Cloudflare from rewriting pages, such as injecting its
// Web Analytics beacon, which the CSP refuses and private pages must not carry.
export const PUBLIC_CACHE = "public, max-age=0, s-maxage=30, must-revalidate, no-transform";
export const PUBLIC_MISS_CACHE = "public, max-age=0, s-maxage=5";
export const PRIVATE_CACHE = "private, no-store, no-transform";

export function withHeaders(response: Response, headers: Record<string, string>): Response {
  const out = new Response(response.body, response);
  for (const [name, value] of Object.entries(headers)) out.headers.set(name, value);
  return out;
}

/** One answer for every link that does not open, so none can be told apart. */
export function publicNotFound(): Response {
  return new Response("Not found", {
    status: 404,
    headers: { ...SECURITY_HEADERS, "content-type": "text/plain; charset=utf-8", "cache-control": PUBLIC_MISS_CACHE, "content-security-policy": DATA_CSP },
  });
}

export function logRequest(entry: Record<string, unknown>): void {
  console.log(JSON.stringify({ event: "request", ...entry }));
}
