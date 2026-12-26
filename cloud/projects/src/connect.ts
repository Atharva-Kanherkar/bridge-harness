import { HttpError } from "../../src/http";
import { account } from "./account";
import { randomHex, randomToken, readState, signState } from "./crypto";
import type { Env } from "./env";
import { authorizeUrl, github, installUrl, readConnection } from "./github";
import { operator } from "./operator";
import { confirmPage, createAppPage, donePage, expiredPage, failedPage } from "./pages";

const TTL_MS = 30 * 60_000;
const people = (raw: string | undefined) => (raw ?? "").split(",").map(id => id.trim()).filter(Boolean);
export const isOneOf = (raw: string | undefined, person: string) => people(raw).includes(person);

const redirect = (location: string) => new Response(null, { status: 302, headers: { location, "cache-control": "no-store", "referrer-policy": "no-referrer" } });

/**
 * Starts connecting GitHub: the page to open, and the code the person compares
 * at the end. Without the code, somebody could send their own link to another
 * person and end up with that person's repositories.
 */
export async function connect(env: Env, person: string, more: boolean): Promise<{ url: string; code: string }> {
  const app = await operator(env).app();
  if (!app && !isOneOf(env.OPERATORS, person)) throw new HttpError(503, "github_not_set_up");
  const id = randomToken(16);
  const code = `${randomHex(2)}-${randomHex(2)}`.toUpperCase();
  await account(env, person).begin(id, TTL_MS);
  const state = await signState(env.KEY_SECRET, "github", { person, id, code }, TTL_MS);
  if (!app) return { url: `${env.PUBLIC_ORIGIN}/github/create?state=${state}`, code };
  return { url: more ? installUrl(app, state) : authorizeUrl(app, env.PUBLIC_ORIGIN, state), code };
}

/** The browser's side of connecting: `/github/<step>`. */
export async function connectRoute(request: Request, env: Env, url: URL, step: string): Promise<Response> {
  const raw = step === "confirm" && request.method === "POST" ? String((await request.formData()).get("state") ?? "") : url.searchParams.get("state");
  if (request.method !== (step === "confirm" ? "POST" : "GET")) throw new HttpError(405, "method_not_allowed");
  const state = await readState(env.KEY_SECRET, "github", raw);
  if (!state?.person || !state.id || !state.code) return expiredPage();
  const { person, id, code: shown } = state;
  const code = url.searchParams.get("code") ?? "";

  if (step === "confirm") {
    const connected = await account(env, person).confirm(id);
    return connected ? donePage((await account(env, person).connection())?.login ?? "") : expiredPage();
  }

  const app = await operator(env).app();
  if (step === "create" || step === "created") {
    if (!isOneOf(env.OPERATORS, person)) throw new HttpError(404, "not_found");
    if (app) return redirect(installUrl(app, raw ?? ""));
    if (step === "create") return createAppPage(env.PUBLIC_ORIGIN, raw ?? "");
    if (!/^[A-Za-z0-9_-]{5,200}$/.test(code)) return expiredPage();
    const made = await github<{ id: number; slug: string; client_id: string; client_secret: string; pem: string }>("POST", `/app-manifests/${code}/conversions`, null).catch(() => null);
    if (!made) return failedPage();
    const fresh = { id: made.id, slug: made.slug, clientId: made.client_id, clientSecret: made.client_secret, pem: made.pem };
    await operator(env).keep(fresh);
    return redirect(installUrl(fresh, raw ?? ""));
  }

  if (step !== "callback" || !app) throw new HttpError(404, "not_found");
  if (!/^[A-Za-z0-9_-]{5,200}$/.test(code)) return expiredPage();
  const connection = await readConnection(app, code).catch(() => null);
  if (!connection) return failedPage();
  if (connection.repos.length === 0 && !url.searchParams.has("installation_id")) return redirect(installUrl(app, raw ?? ""));
  if (!(await account(env, person).offer(id, connection))) return expiredPage();
  return confirmPage(connection.login, shown, raw ?? "");
}
