/**
 * A9 on the web: `/api/a/:id/storage` for a signed-in reader at the role the
 * gate gives them, and the viewer's CSP for the sandbox host. The storage
 * rules themselves are tested against a real `PageRoom` in
 * `cloud/test/page-storage.test.ts`; here the room is a fake that records
 * what this Worker asked of it.
 */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { PagesEnv } from "../src/env";
import { sandboxOrigin, VIEWER_CSP, viewerCsp } from "../src/http";
import { apiRoute, privateRoute } from "../src/private";
import { SESSION_COOKIE, sign, type WebSession } from "../src/tickets";
import { grant, seedArtifact, seedPerson } from "./seed";

const ORIGIN = "https://pages.test";
const SAME = { origin: ORIGIN, "sec-fetch-site": "same-origin" };
const nowS = () => Math.floor(Date.now() / 1000);

async function cookieFor(personId: string): Promise<string> {
  const session: WebSession = { typ: "web_sess", personId, sid: `session_${personId.slice(-6)}`, email: `${personId}@example.org`, emailVerified: true, iat: nowS(), exp: nowS() + 3600 };
  return `${SESSION_COOKIE}=${await sign(env, session)}`;
}

interface Call {
  method: string;
  args: unknown[];
}

class FakeRoom {
  readonly calls: Call[] = [];
  async storageGet(...args: unknown[]) {
    this.calls.push({ method: "storageGet", args });
    return { ok: true, value: "v", rev: 3 };
  }
  async storageSet(...args: unknown[]) {
    this.calls.push({ method: "storageSet", args });
    return { ok: true, rev: 4 };
  }
  async storageDelete(...args: unknown[]) {
    this.calls.push({ method: "storageDelete", args });
    return { ok: false, status: 409, error: "storage_conflict", extra: { current_rev: 4, current_value: "w" } };
  }
  async storageList(...args: unknown[]) {
    this.calls.push({ method: "storageList", args });
    return { ok: true, items: [], cursor: null };
  }
}

function withRoom(): { env: PagesEnv; room: FakeRoom } {
  const room = new FakeRoom();
  const namespace = { idFromName: (name: string) => name, get: () => room };
  return { env: { ...(env as unknown as PagesEnv), PAGE_ROOM: namespace as never }, room };
}

async function api(target: PagesEnv, path: string, init: { method?: string; cookie?: string; headers?: Record<string, string>; body?: unknown } = {}) {
  const url = new URL(`${ORIGIN}${path}`);
  const headers: Record<string, string> = { ...init.headers };
  if (init.cookie) headers.cookie = init.cookie;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const request = new Request(url, { method: init.method ?? "GET", headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
  const response = await apiRoute(request, target, url, url.pathname.split("/").filter(Boolean).slice(1));
  return { status: response.status, body: (await response.json()) as Record<string, unknown>, headers: response.headers };
}

const WRITE = { block_id: "board", scope: "shared", key: "items", value: "[]" };

describe("block storage on /a/", () => {
  it("needs a session, a same-origin write, a reader, and the room binding", async () => {
    const seeded = await seedArtifact();
    const { env: target, room } = withRoom();
    const path = `/api/a/${seeded.artifactId}/storage`;
    expect((await api(target, `${path}?block_id=b&scope=shared&key=k`)).status).toBe(401);
    const owner = await cookieFor(seeded.personId);
    const crossSite = await api(target, path, { method: "PUT", cookie: owner, headers: { origin: "https://evil.example", "sec-fetch-site": "cross-site" }, body: WRITE });
    expect(crossSite).toMatchObject({ status: 403, body: { error: "cross_origin" } });
    expect((await api(target, path, { method: "PUT", cookie: owner, body: WRITE })).status).toBe(403);
    expect((await api(target, `${path}?block_id=b&scope=shared&key=k`, { method: "DELETE", cookie: owner })).status).toBe(403);
    const stranger = await cookieFor(await seedPerson());
    expect(await api(target, `${path}?block_id=b&scope=shared&key=k`, { cookie: stranger })).toMatchObject({ status: 404, body: { error: "not_found" } });
    expect(await api(env as unknown as PagesEnv, `${path}?block_id=b&scope=shared&key=k`, { cookie: owner })).toMatchObject({ status: 503, body: { error: "storage_unavailable" } });
    expect((await api(target, `${path}/extra`, { cookie: owner })).status).toBe(404);
    expect(room.calls).toEqual([]);
  });

  it("writes as the verified reader at their role, and opens shared writes to viewers only when the artifact allows it", async () => {
    const seeded = await seedArtifact();
    const viewer = await seedPerson();
    const commenter = await seedPerson();
    await grant(seeded.artifactId, viewer, "viewer", seeded.personId);
    await grant(seeded.artifactId, commenter, "commenter", seeded.personId);
    const { env: target, room } = withRoom();
    const path = `/api/a/${seeded.artifactId}/storage`;

    const asViewer = await cookieFor(viewer);
    const read = await api(target, `${path}?block_id=board&scope=personal&key=items`, { cookie: asViewer });
    expect(read).toMatchObject({ status: 200, body: { value: "v", rev: 3 } });
    expect(read.headers.get("cache-control")).toContain("no-store");
    expect(room.calls.at(-1)).toMatchObject({ method: "storageGet", args: [seeded.ownerId, { blockId: "board", scope: "personal", owner: viewer, key: "items" }] });
    expect(await api(target, path, { method: "PUT", cookie: asViewer, headers: SAME, body: WRITE })).toMatchObject({ status: 403, body: { error: "storage_write_refused" } });
    expect((await api(target, path, { method: "PUT", cookie: asViewer, headers: SAME, body: { ...WRITE, scope: "personal" } })).body).toEqual({ rev: 4 });
    expect(room.calls.at(-1)).toMatchObject({ method: "storageSet", args: [seeded.ownerId, { blockId: "board", scope: "personal", owner: viewer, key: "items" }, "[]", null, viewer] });

    const asCommenter = await cookieFor(commenter);
    expect((await api(target, path, { method: "PUT", cookie: asCommenter, headers: SAME, body: { ...WRITE, if_rev: 0 } })).body).toEqual({ rev: 4 });
    expect(room.calls.at(-1)?.args.slice(1)).toEqual([{ blockId: "board", scope: "shared", owner: "", key: "items" }, "[]", 0, commenter]);
    const conflict = await api(target, `${path}?block_id=board&scope=shared&key=items&if_rev=2`, { method: "DELETE", cookie: asCommenter, headers: SAME });
    expect(conflict).toMatchObject({ status: 409, body: { error: "storage_conflict", current_rev: 4, current_value: "w" } });

    await env.DB.prepare("UPDATE artifacts SET allow_viewer_shared_storage = 1, grant_epoch = grant_epoch + 1 WHERE id = ?").bind(seeded.artifactId).run();
    expect((await api(target, path, { method: "PUT", cookie: asViewer, headers: SAME, body: WRITE })).status).toBe(200);
  });

  it("refuses bad shapes before the room", async () => {
    const seeded = await seedArtifact();
    const { env: target, room } = withRoom();
    const owner = await cookieFor(seeded.personId);
    const path = `/api/a/${seeded.artifactId}/storage`;
    expect((await api(target, path, { method: "PUT", cookie: owner, headers: SAME, body: { ...WRITE, block_id: "a b" } })).status).toBe(400);
    expect((await api(target, `${path}?block_id=b&scope=team&key=k`, { cookie: owner })).status).toBe(400);
    expect((await api(target, path, { method: "POST", cookie: owner, headers: SAME, body: WRITE })).status).toBe(405);
    expect(room.calls).toEqual([]);
  });
});

describe("the sandbox host in the viewer's policy", () => {
  it("accepts an https origin or a local one, and nothing else", () => {
    expect(sandboxOrigin("https://bridge-sandbox-staging.example.workers.dev")).toBe("https://bridge-sandbox-staging.example.workers.dev");
    expect(sandboxOrigin("http://localhost:8790")).toBe("http://localhost:8790");
    for (const bad of [undefined, "", "http://evil.example", "https://evil.example/path", "https://a.example; script-src *", "*"]) expect(sandboxOrigin(bad)).toBeNull();
  });

  it("frames only the sandbox host, and nothing without one", async () => {
    expect(viewerCsp(null)).toBe(VIEWER_CSP);
    expect(VIEWER_CSP).not.toContain("frame-src");
    expect(viewerCsp("https://sb.example")).toContain("frame-src https://sb.example; base-uri 'none'");
    expect(viewerCsp("https://sb.example")).toContain("frame-ancestors 'none'");

    const seeded = await seedArtifact();
    const target = { ...(env as unknown as PagesEnv), SANDBOX_ORIGIN: "https://sb.example" };
    const url = new URL(`${ORIGIN}/a/${seeded.artifactId}`);
    const response = await privateRoute(new Request(url, { headers: { cookie: await cookieFor(seeded.personId) } }), target, url, [seeded.artifactId]);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toContain("frame-src https://sb.example;");
    const boot = JSON.parse((await response.text()).match(/<script type="application\/json" id="bridge-boot">(.*?)<\/script>/)?.[1] ?? "null");
    expect(boot).toMatchObject({ mode: "private", sandboxOrigin: "https://sb.example", viewerSharedWrites: false });
  });
});
