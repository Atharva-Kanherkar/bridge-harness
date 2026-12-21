import { FRAME_POLICY, FRAME_VERSION, HTML_FRAME_PATH, HTML_POLICY, relayPage } from "../../../shared/interactive/frame";

/**
 * `bridge-sandbox-<env>` (A9): serves the relay interactive blocks run in, on
 * a site outside the viewer's, so the blocks share no cookies, storage or
 * cache with it. It holds no data and calls nothing.
 */
export interface SandboxEnv {
  /** Comma-separated origins that may frame the relay, such as the viewer's `PAGES_ORIGIN`. */
  HOST_ORIGINS?: string;
}

const ORIGIN = /^(https:\/\/[a-z0-9.-]+|http:\/\/(localhost|127\.0\.0\.1))(:\d{1,5})?$/;

/** The configured hosts that are well-formed origins; anything else is dropped, never echoed. */
export function hostOrigins(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter((origin) => ORIGIN.test(origin));
}

const PERMISSIONS = "camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=(), payment=(), usb=(), bluetooth=(), interest-cohort=()";

export function frameHeaders(hosts: readonly string[], policy: string = FRAME_POLICY): Record<string, string> {
  return {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": `${policy}; frame-ancestors ${hosts.length > 0 ? hosts.join(" ") : "'none'"}`,
    "permissions-policy": PERMISSIONS,
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "cross-origin",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-dns-prefetch-control": "off",
    "cache-control": "public, max-age=300",
  };
}

const plain = (status: number, body: string, extra: Record<string, string> = {}) =>
  new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "no-store", ...extra } });

export default {
  async fetch(request: Request, env: SandboxEnv): Promise<Response> {
    const url = new URL(request.url);
    // An app block's relay, or an HTML block's, which may load the library hosts (A15).
    const policy = url.pathname === `/frame/v${FRAME_VERSION}` ? FRAME_POLICY : url.pathname === HTML_FRAME_PATH ? HTML_POLICY : null;
    if (policy === null) return plain(404, "Not found");
    if (request.method !== "GET" && request.method !== "HEAD") return plain(405, "Method not allowed", { allow: "GET, HEAD" });
    const hosts = hostOrigins(env.HOST_ORIGINS);
    return new Response(request.method === "HEAD" ? null : relayPage(hosts), { status: 200, headers: frameHeaders(hosts, policy) });
  },
} satisfies ExportedHandler<SandboxEnv>;
