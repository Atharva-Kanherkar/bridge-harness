import { recordEvent } from "../../src/artifact-events";
import { newArtifactScopedId, PUBLIC_TOKEN } from "../../src/artifact-ids";
import { tokenHash } from "../../src/artifact-tokens";
import { iso } from "../../src/bytes";
import { HttpError } from "../../src/http";
import { readJson } from "../../src/validate";
import { newAuditId } from "../../src/directory";
import { ipKey, RATE_LIMITS } from "../../src/rate-limit";
import { sameOrigin } from "./auth";
import type { PagesEnv } from "./env";
import { genericCard, renderShell, viewerTemplate } from "./html";
import { DATA_CSP, SECURITY_HEADERS, VIEWER_CSP, publicNotFound } from "./http";
import { openLink } from "./public";

/**
 * Abuse reports on public pages (A12). A reader reports from
 * `/p/<token>/report`, which carries a Turnstile check. The answer is the same
 * `202` whether or not the link opens, so the route is no oracle for tokens.
 * The raw IP is never stored: only a keyed hash, which changes each day.
 */

export const REPORT_REASONS = ["phishing", "malware", "harassment", "copyright", "pii", "other"] as const;
export const REPORT_DETAIL_MAX = 1_000;
export const REPORT_BODY_MAX = 8_192;
const DEDUPE_MS = 24 * 60 * 60 * 1000;
const TURNSTILE = "https://challenges.cloudflare.com";
export const SITEVERIFY = `${TURNSTILE}/turnstile/v0/siteverify`;

/** The viewer's policy, plus the Turnstile widget's script and frame. Only the report page carries it. */
export const REPORT_CSP = VIEWER_CSP.replace("script-src 'self'", `script-src 'self' ${TURNSTILE}`).replace(
  "base-uri 'none'",
  `frame-src ${TURNSTILE}; base-uri 'none'`,
);

function answer(status: number, body: Record<string, unknown>, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...SECURITY_HEADERS, "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "content-security-policy": DATA_CSP, ...extra },
  });
}

const accepted = () => answer(202, { ok: true });

interface ReportConfig {
  siteKey: string | null;
  secret: string | null;
  /** `REPORT_IP_SALT`, else `VIEWER_TICKET_KEY`; a blank salt falls through. */
  hashKey: string | null;
}

/** The report settings, each trimmed once: a trailing newline from `wrangler secret put` changes nothing. */
const clean = (value: string | undefined) => value?.trim() || null;

export function reportConfig(env: PagesEnv): ReportConfig {
  return {
    siteKey: clean(env.TURNSTILE_SITE_KEY),
    secret: clean(env.TURNSTILE_SECRET_KEY),
    hashKey: clean(env.REPORT_IP_SALT) ?? clean(env.VIEWER_TICKET_KEY),
  };
}

/**
 * The site key, only when a report can be taken: the secret and a hash key
 * are set too. Short of that the form says reporting is unavailable up front,
 * rather than failing every submit with a 503.
 */
function openSiteKey(config: ReportConfig): string | null {
  return config.secret && config.hashKey ? config.siteKey : null;
}

/** GET `/p/<token>/report`: the report form, never cached. */
export async function reportPage(request: Request, env: PagesEnv, url: URL, token: string): Promise<Response> {
  const artifact = await openLink(env, token);
  if (!artifact) return publicNotFound();
  const template = await viewerTemplate(env, url.origin);
  const html = renderShell(template.html, {
    title: `Report ${artifact.published_title || "Untitled"}`,
    card: genericCard(env.PAGES_ORIGIN ?? url.origin),
    boot: { mode: "report", title: artifact.published_title, siteKey: openSiteKey(reportConfig(env)) },
  });
  // `no-transform`, like every page here: an edge rewrite would only be blocked by the CSP.
  return new Response(request.method === "HEAD" ? null : html, {
    headers: { ...SECURITY_HEADERS, "content-type": "text/html; charset=utf-8", "cache-control": "no-store, no-transform", "content-security-policy": REPORT_CSP },
  });
}

/**
 * Drop control characters but tab and newline (C0, DEL and C1): nothing a
 * reader types, and an escape sequence in the operator's terminal.
 */
export function withoutControls(text: string): string {
  let out = "";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    const control = (code < 0x20 && code !== 0x09 && code !== 0x0a) || (code >= 0x7f && code <= 0x9f);
    if (!control) out += char;
  }
  return out;
}

interface ReportInput {
  reason: (typeof REPORT_REASONS)[number];
  detail: string;
  turnstile: string;
}

function parse(value: unknown): ReportInput | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { reason, detail = "", turnstile } = value as Record<string, unknown>;
  if (typeof reason !== "string" || !(REPORT_REASONS as readonly string[]).includes(reason)) return null;
  if (typeof detail !== "string" || detail.length > REPORT_DETAIL_MAX) return null;
  if (typeof turnstile !== "string" || turnstile.length === 0 || turnstile.length > 2_048) return null;
  return { reason: reason as ReportInput["reason"], detail: withoutControls(detail).trim(), turnstile };
}

/** The action the widget renders with and siteverify must answer, so a token minted for another form is refused. */
export const TURNSTILE_ACTION = "report";
const SITEVERIFY_TIMEOUT_MS = 5_000;
/**
 * Cloudflare's documented test secrets (always pass, always fail, spent):
 * `[123]x`, 31 zeros, `AA`. Their answers carry `example.com` and no action.
 */
export const TEST_SECRET = /^[123]x0{31}AA$/;

type Verdict = "pass" | "fail" | "unavailable";

/**
 * Siteverify, with a timeout. A network error, a 429, a 5xx or a body that
 * is not an object is Cloudflare's trouble, not the reader's failure, so it
 * answers `unavailable`. A pass must carry this form's action and this
 * Worker's hostname; with a test secret, Cloudflare's fixed test answer
 * (`example.com`, no action) passes instead.
 */
async function turnstileVerdict(secret: string, token: string, ip: string | null, hostname: string): Promise<Verdict> {
  const form = new FormData();
  form.set("secret", secret);
  form.set("response", token);
  if (ip) form.set("remoteip", ip);
  let response: Response;
  let parsed: unknown;
  try {
    response = await fetch(SITEVERIFY, { method: "POST", body: form, signal: AbortSignal.timeout(SITEVERIFY_TIMEOUT_MS) });
    if (response.status === 429 || response.status >= 500) return "unavailable";
    parsed = await response.json();
  } catch {
    return "unavailable";
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return "unavailable";
  const body = parsed as { success?: unknown; action?: unknown; hostname?: unknown };
  if (!response.ok || body.success !== true) return "fail";
  if (TEST_SECRET.test(secret) && body.hostname === "example.com" && (body.action === undefined || body.action === "")) return "pass";
  return body.action === TURNSTILE_ACTION && body.hostname === hostname ? "pass" : "fail";
}

/**
 * `hex(HMAC-SHA256(key, "report-ip:v1:<YYYY-MM-DD>:<ip key>"))`. The IP key is
 * the rate limit's (an IPv6 /64), so rotating the host half of an address
 * does not get past the dedupe. The prefix keeps this MAC apart from anything
 * else the fallback key signs.
 */
export async function reporterHash(key: string, address: string, now: number): Promise<string> {
  const encoder = new TextEncoder();
  const hmac = await crypto.subtle.importKey("raw", encoder.encode(key.trim()), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", hmac, encoder.encode(`report-ip:v1:${iso(now).slice(0, 10)}:${address}`));
  return Array.from(new Uint8Array(mac), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** `RL_REPORT`'s key: the caller's IP key and the token's hash, or the IP key alone for a malformed token. */
export async function reportLimitKey(request: Request, token: string): Promise<string> {
  return PUBLIC_TOKEN.test(token) ? `${ipKey(request)}:tok:${(await tokenHash(token)).slice(0, 16)}` : ipKey(request);
}

/** POST `/p/<token>/report`. */
export async function submitReport(request: Request, env: PagesEnv, url: URL, token: string, now = Date.now()): Promise<Response> {
  if (!sameOrigin(env, request, url)) return answer(403, { error: "cross_origin" });
  let input: ReportInput | null;
  try {
    // Capped while it streams: a chunked or HTTP/2 body has no length header to trust.
    input = parse(await readJson(request, REPORT_BODY_MAX));
  } catch (error) {
    if (error instanceof HttpError && error.status === 413) return answer(413, { error: "too_large" });
    if (error instanceof HttpError && error.status === 415) return answer(415, { error: "unsupported_media_type" });
    input = null;
  }
  if (!input) return answer(400, { error: "bad_request" });
  const { secret, hashKey } = reportConfig(env);
  if (!secret || !hashKey) return answer(503, { error: "reports_unavailable" });
  // The limit runs before Turnstile and before the link is opened: every
  // token, live or not, meets it the same way, so a 429 says nothing about
  // the token, and siteverify is never called past it.
  if (env.RL_REPORT && !(await env.RL_REPORT.limit({ key: await reportLimitKey(request, token) })).success) {
    const seconds = RATE_LIMITS.RL_REPORT.period;
    return answer(429, { error: "rate_limited", retry_after_s: seconds }, { "retry-after": String(seconds) });
  }
  const ip = request.headers.get("cf-connecting-ip");
  const verdict = await turnstileVerdict(secret, input.turnstile, ip, new URL(env.PAGES_ORIGIN ?? url.origin).hostname);
  if (verdict === "unavailable") return answer(503, { error: "turnstile_unavailable" });
  if (verdict === "fail") return answer(403, { error: "turnstile_failed" });
  const artifact = await openLink(env, token);
  if (!artifact) return accepted();
  const hash = await reporterHash(hashKey, ipKey(request), now);
  const at = iso(now);
  const id = newArtifactScopedId("arep");
  // One batch: the dedupe check and the insert cannot be split by a racing report.
  const stored = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO artifact_reports (id, artifact_id, org_id, reason, detail, reporter_ip_hash, status, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, 'open', ?7
       WHERE NOT EXISTS (SELECT 1 FROM artifact_reports WHERE artifact_id = ?2 AND reporter_ip_hash = ?6 AND created_at > ?8)`,
    ).bind(id, artifact.id, artifact.g_org, input.reason, input.detail, hash, at, iso(now - DEDUPE_MS)),
    env.DB.prepare(
      `INSERT INTO audit_events (id, org_id, actor_person_id, actor_device_id, action, target_kind, target_id, detail, at)
       SELECT ?1, ?2, NULL, NULL, 'artifact.report', 'artifact', ?3, ?4, ?5 WHERE changes() > 0`,
    ).bind(newAuditId(), artifact.g_org, artifact.id, JSON.stringify({ report_id: id, reason: input.reason, actor_kind: "anonymous" }), at),
  ]);
  if ((stored[0]?.meta.changes ?? 0) > 0) recordEvent(env, "report_submit", { owner: artifact.owner_id, org: artifact.g_org, status: 202 });
  return accepted();
}
