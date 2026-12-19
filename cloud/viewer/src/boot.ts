// What bridge-pages tells the viewer about this page, in the
// `<script type="application/json" id="bridge-boot">` it writes into the head
// (cloud/pages/src/html.ts). Never script: read as data.

export type Refusal = "no_access" | "policy_off" | "taken_down" | "unpublished";

export type Boot =
  | { mode: "public"; title: string; currentVersion: string; sandboxOrigin?: string | null; /** Framed by another site (`/p/<token>/embed`, A10). */ embed?: boolean }
  | {
      mode: "private";
      artifactId: string;
      role: string;
      title: string;
      currentVersion: string;
      version: string;
      history: boolean;
      /** The interactive blocks' host (A9); absent or null runs no blocks. */
      sandboxOrigin?: string | null;
      viewerSharedWrites?: boolean;
    }
  | { mode: "signed_out"; signIn: string }
  | { mode: "invite" }
  | { mode: Refusal; canRequest: boolean; artifactId: string | null };

const HASH = /^[0-9a-f]{64}$/;
const ARTIFACT = /^art_[A-Za-z0-9]{24}$/;
const REFUSALS: readonly string[] = ["no_access", "policy_off", "taken_down", "unpublished"];
const SANDBOX = /^(?:https:\/\/[a-z0-9.-]+|http:\/\/(?:localhost|127\.0\.0\.1))(?::\d{1,5})?$/;

/** The interactive blocks' host (A9), as `bridge-pages` checks it; anything else leaves the blocks off. */
function sandboxOf(value: unknown): string | null {
  return typeof value === "string" && SANDBOX.test(value) ? value : null;
}

export function readBoot(doc: Document = document): Boot | null {
  const raw = doc.getElementById("bridge-boot")?.textContent;
  if (!raw) return null;
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
  const text = (key: string) => (typeof value[key] === "string" ? (value[key] as string) : "");
  switch (value.mode) {
    case "public":
      return HASH.test(text("currentVersion"))
        ? { mode: "public", title: text("title"), currentVersion: text("currentVersion"), sandboxOrigin: sandboxOf(value.sandboxOrigin), ...(value.embed === true ? { embed: true } : {}) }
        : null;
    case "private":
      if (!ARTIFACT.test(text("artifactId")) || !HASH.test(text("version"))) return null;
      return {
        mode: "private",
        artifactId: text("artifactId"),
        role: text("role"),
        title: text("title"),
        currentVersion: text("currentVersion"),
        version: text("version"),
        history: value.history === true,
        sandboxOrigin: sandboxOf(value.sandboxOrigin),
        viewerSharedWrites: value.viewerSharedWrites === true,
      };
    case "invite":
      return { mode: "invite" };
    case "signed_out":
      return { mode: "signed_out", signIn: text("signIn").startsWith("/auth/start") ? text("signIn") : "/auth/start" };
    default:
      if (typeof value.mode !== "string" || !REFUSALS.includes(value.mode)) return null;
      return { mode: value.mode as Refusal, canRequest: value.canRequest === true, artifactId: ARTIFACT.test(text("artifactId")) ? text("artifactId") : null };
  }
}

export type Reading = Extract<Boot, { mode: "public" | "private" }>;

/** Where this page's bundle, images and pointer are, relative to the page's own route. */
export function routesFor(boot: Reading, pathname: string): { bundle: string; asset: (sha256: string) => string; pointer: string } {
  const base = boot.mode === "private" ? `/a/${boot.artifactId}` : (/^\/p\/[^/]+/.exec(pathname)?.[0] ?? pathname.replace(/\/$/, ""));
  const version = boot.mode === "private" ? boot.version : boot.currentVersion;
  return { bundle: `${base}/bundle/${version}.json`, asset: (sha256) => `${base}/assets/${sha256}`, pointer: `${base}/pointer` };
}

/** Whether the reader is on the latest version, rather than reading history. */
export function followsLatest(boot: Reading): boolean {
  return boot.mode === "public" || boot.version === boot.currentVersion;
}

/**
 * The same page moved to the version a fresh pointer names, or null when it
 * names nothing new. A reader on an older version (history) stays there.
 */
export function movedTo(boot: Reading, pointer: unknown): Reading | null {
  if (!followsLatest(boot)) return null;
  const next = (pointer as { current_version?: unknown } | null)?.current_version;
  if (typeof next !== "string" || !HASH.test(next) || next === boot.currentVersion) return null;
  return boot.mode === "private" ? { ...boot, currentVersion: next, version: next } : { ...boot, currentVersion: next };
}

/**
 * Whether a fresh pointer says this reader lost the version on screen: a
 * private reader on a version other than the current one, once the owner
 * turned history off for them.
 */
export function historyRevoked(boot: Reading, pointer: unknown): boolean {
  if (boot.mode !== "private") return false;
  const value = pointer as { current_version?: unknown; allow_history?: unknown } | null;
  return value?.allow_history === false && typeof value.current_version === "string" && value.current_version !== boot.version;
}
