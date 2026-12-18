/**
 * A8 on the web: `/api/a/:id/comments*` for a signed-in reader at the role
 * the gate gives them. The comment rules themselves are tested against a real
 * `PageRoom` in `cloud/test/page-comments.test.ts`; here the room is a fake
 * that records what this Worker asked of it.
 */
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { PagesEnv } from "../src/env";
import { apiRoute } from "../src/private";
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

/** A page room that answers like the real one and records every call. */
class FakeRoom {
  readonly calls: Call[] = [];
  private record(method: string, args: unknown[]) {
    this.calls.push({ method, args });
  }
  private comment(personId: string, body: string) {
    const id = crypto.randomUUID();
    return { id, thread_id: id, parent_id: null, body, author_person_id: personId, actor: "person", deleted: false, created_at: "", updated_at: "" };
  }
  async listComments(...args: unknown[]) {
    this.record("listComments", args);
    return { ok: true, threads: [] };
  }
  async addComment(...args: unknown[]) {
    this.record("addComment", args);
    const input = args[1] as { personId: string; body: string; dispatch: unknown };
    return { ok: true, comment: this.comment(input.personId, input.body), dispatch: null, rateLimited: null };
  }
  async editComment(...args: unknown[]) {
    this.record("editComment", args);
    return { ok: true, comment: this.comment(String(args[2]), String(args[3])) };
  }
  async deleteComment(...args: unknown[]) {
    this.record("deleteComment", args);
    return { ok: true, comment: { ...this.comment(String(args[2]), ""), deleted: true } };
  }
  async resolveThread(...args: unknown[]) {
    this.record("resolveThread", args);
    return { ok: true, thread_id: args[1] };
  }
  async requestDispatch(...args: unknown[]) {
    this.record("requestDispatch", args);
    return {
      ok: true,
      dispatch: { id: crypto.randomUUID(), thread_id: args[1], comment_id: args[1], status: "queued", requested_by: args[2], attempts: 0, error_code: null, reply_comment_id: null, lease_expires_at: null, created_at: "", updated_at: "" },
    };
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

const commentId = "0f8fad5b-d9cb-469f-a165-70867728950e";

describe("comments on /a/", () => {
  it("needs a session, a same-origin write, a reader, and the room binding", async () => {
    const seeded = await seedArtifact();
    const { env: target, room } = withRoom();
    const path = `/api/a/${seeded.artifactId}/comments`;
    expect((await api(target, path)).status).toBe(401);
    const owner = await cookieFor(seeded.personId);
    const crossSite = await api(target, path, { method: "POST", cookie: owner, headers: { origin: "https://evil.example", "sec-fetch-site": "cross-site" }, body: { body: "hi" } });
    expect(crossSite).toMatchObject({ status: 403, body: { error: "cross_origin" } });
    expect((await api(target, path, { method: "POST", cookie: owner, body: { body: "hi" } })).status).toBe(403);
    const stranger = await cookieFor(await seedPerson());
    expect(await api(target, path, { cookie: stranger })).toMatchObject({ status: 404, body: { error: "not_found" } });
    expect(await api(env as unknown as PagesEnv, path, { cookie: owner })).toMatchObject({ status: 503, body: { error: "comments_unavailable" } });
    expect(room.calls).toEqual([]);
  });

  it("serves each role what it may do, with the reader as the author", async () => {
    const seeded = await seedArtifact();
    const viewer = await seedPerson();
    const commenter = await seedPerson();
    const editor = await seedPerson();
    await grant(seeded.artifactId, viewer, "viewer", seeded.personId);
    await grant(seeded.artifactId, commenter, "commenter", seeded.personId);
    await grant(seeded.artifactId, editor, "editor", seeded.personId);
    const { env: target, room } = withRoom();
    const base = `/api/a/${seeded.artifactId}/comments`;

    const asViewer = await cookieFor(viewer);
    const listed = await api(target, base, { cookie: asViewer });
    expect(listed.status).toBe(200);
    expect(listed.body).toMatchObject({ role: "viewer", can_comment: false, can_send_to_agent: false, is_agent_person: false });
    expect(listed.headers.get("cache-control")).toContain("no-store");
    expect((await api(target, base, { method: "POST", cookie: asViewer, headers: SAME, body: { body: "hi" } })).status).toBe(403);

    const asCommenter = await cookieFor(commenter);
    const added = await api(target, base, { method: "POST", cookie: asCommenter, headers: SAME, body: { body: "A question", anchor: { exact: "hello", prefix: "", suffix: "", start_utf16: 8, end_utf16: 13 } } });
    expect(added.status).toBe(201);
    const input = room.calls.at(-1)?.args[1] as { personId: string; actor: string; dispatch: unknown; reply: unknown };
    expect(input).toMatchObject({ personId: commenter, actor: "person", dispatch: null, reply: null });
    expect(room.calls.at(-1)?.args[0]).toBe(seeded.ownerId);
    for (const extra of [{ actor: "agent:claude" }, { dispatch_id: commentId, claim_token: "x".repeat(32) }]) {
      expect((await api(target, base, { method: "POST", cookie: asCommenter, headers: SAME, body: { body: "x", ...extra } })).status).toBe(400);
    }
    expect((await api(target, base, { method: "POST", cookie: asCommenter, headers: SAME, body: { body: "agent?", send_to_agent: true } })).status).toBe(403);
    expect((await api(target, `${base}/${commentId}/dispatch`, { method: "POST", cookie: asCommenter, headers: SAME })).status).toBe(403);
    expect((await api(target, `${base}/${commentId}/resolve`, { method: "POST", cookie: asCommenter, headers: SAME, body: { resolved: true } })).status).toBe(200);
    expect(room.calls.at(-1)).toMatchObject({ method: "resolveThread", args: [seeded.ownerId, commentId, commenter, true, false] });
    expect((await api(target, `${base}/${commentId}`, { method: "PATCH", cookie: asCommenter, headers: SAME, body: { body: "Edited" } })).status).toBe(200);
    expect(room.calls.at(-1)).toMatchObject({ method: "editComment", args: [seeded.ownerId, commentId, commenter, "Edited"] });
    expect((await api(target, `${base}/${commentId}`, { method: "DELETE", cookie: asCommenter, headers: SAME })).status).toBe(200);
    expect(room.calls.at(-1)).toMatchObject({ method: "deleteComment", args: [seeded.ownerId, commentId, commenter] });

    const asEditor = await cookieFor(editor);
    expect((await api(target, `${base}/${commentId}/resolve`, { method: "POST", cookie: asEditor, headers: SAME, body: { resolved: true } })).status).toBe(200);
    expect(room.calls.at(-1)?.args.at(-1)).toBe(true);
    const asked = await api(target, `${base}/${commentId}/dispatch`, { method: "POST", cookie: asEditor, headers: SAME });
    expect(asked.status).toBe(201);
    expect(room.calls.at(-1)).toMatchObject({ method: "requestDispatch", args: [seeded.ownerId, commentId, editor, seeded.personId] });
    expect(asked.body.dispatch).toMatchObject({ status: "queued", waiting_for_owner: true });

    expect((await api(target, `${base}/not-an-id`, { method: "PATCH", cookie: asEditor, headers: SAME, body: { body: "x" } })).status).toBe(404);
    expect((await api(target, `${base}/${commentId}/anchor`, { method: "PATCH", cookie: asEditor, headers: SAME, body: {} })).status).toBe(404);
  });

  it("never serves comments on a public link", async () => {
    const seeded = await seedArtifact();
    const response = await exports.default.fetch(new Request(`${ORIGIN}/api/p/${seeded.token}/comments`, { headers: { cookie: await cookieFor(seeded.personId) } }));
    expect(response.status).toBe(404);
    const page = await exports.default.fetch(new Request(`${ORIGIN}/p/${seeded.token}`));
    expect(await page.text()).not.toContain("/comments");
  });
});
