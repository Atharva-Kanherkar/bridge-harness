// What bridge-pages tells the viewer about this page, in the
// `<script type="application/json" id="bridge-boot">` it writes into the head
// (cloud/pages/src/html.ts). Never script: read as data.

export type Refusal = "no_access" | "policy_off" | "taken_down" | "unpublished";

export type Boot =
  | { mode: "public"; title: string; currentVersion: string }
  | { mode: "private"; artifactId: string; role: string; title: string; currentVersion: string; version: string; history: boolean }
  | { mode: "signed_out"; signIn: string }
  | { mode: "invite" }
  | { mode: Refusal; canRequest: boolean; artifactId: string | null };

const HASH = /^[0-9a-f]{64}$/;
const ARTIFACT = /^art_[A-Za-z0-9]{24}$/;
const REFUSALS: readonly string[] = ["no_access", "policy_off", "taken_down", "unpublished"];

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
      return HASH.test(text("currentVersion")) ? { mode: "public", title: text("title"), currentVersion: text("currentVersion") } : null;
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

/** Where this page's bundle and images are, relative to the page's own route. */
export function routesFor(boot: Extract<Boot, { mode: "public" | "private" }>, pathname: string): { bundle: string; asset: (sha256: string) => string } {
  const base = boot.mode === "private" ? `/a/${boot.artifactId}` : (/^\/p\/[^/]+/.exec(pathname)?.[0] ?? pathname.replace(/\/$/, ""));
  const version = boot.mode === "private" ? boot.version : boot.currentVersion;
  return { bundle: `${base}/bundle/${version}.json`, asset: (sha256) => `${base}/assets/${sha256}` };
}
