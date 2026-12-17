/**
 * A8: comments on a synced page and the agent requests they raise. Checks
 * from `testing/feat-artifacts.md` (A8 test plan, `page-comments.test.ts`).
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resetApnsTokenCache } from "../src/apns";
import { decodeFrame, KIND, type Frame } from "../src/live-frames";
import { COMMENT_LIMITS } from "../src/room-comments";
import { call, callJson, FakeWorkOS, makeKey, type SignedIn, type SigningKey } from "./helpers";
import { orgFixture, type Org, type Person } from "./org-fixture";
import { changes, newPageId, Page, pushPage, wireUpdate } from "./pages-fixture";
import { WorkosDirectoryFake } from "./workos-fake";

let key: SigningKey;
const fixture = orgFixture(() => key);

interface SentPush {
  token: string;
  body: { aps: Record<string, unknown>; bridge?: Record<string, unknown> };
}

let apnsSent: SentPush[];

beforeAll(async () => {
  key = await makeKey("comments-key");
});

beforeEach(() => {
  resetApnsTokenCache();
  apnsSent = [];
  const workos = new FakeWorkOS();
  workos.publish("client_test_primary", key);
  new WorkosDirectoryFake().install(workos);
  const directory = workos.other;
  workos.other = async (request) => {
    const found = /^https:\/\/api(?:\.sandbox)?\.push\.apple\.com\/3\/device\/([0-9a-f]+)$/.exec(request.url);
    if (!found) return directory ? directory(request) : null;
    apnsSent.push({ token: found[1] ?? "", body: await request.json() });
    return new Response(null, { status: 200 });
  };
  workos.install();
});

afterEach(() => vi.restoreAllMocks());

interface CommentOut {
  id: string;
  thread_id: string;
  parent_id: string | null;
  body: string;
  author_person_id: string;
  author_name: string;
  actor: string;
  label: string;
  mine: boolean;
  deleted: boolean;
}

interface DispatchOut {
  id: string;
  thread_id: string;
  comment_id: string;
  status: string;
  requested_by: string;
  attempts: number;
  error_code: string | null;
  reply_comment_id: string | null;
  waiting_for_owner: boolean;
  waiting_for_you: boolean;
}

interface ThreadOut {
  thread_id: string;
  anchor: Record<string, unknown> | null;
  yjs_start: string | null;
  resolved: boolean;
  comments: CommentOut[];
  dispatch: DispatchOut | null;
}

interface Listed {
  role: string;
  can_comment: boolean;
  can_resolve_any: boolean;
  can_send_to_agent: boolean;
  is_agent_person: boolean;
  agent_comments: string;
  threads: ThreadOut[];
}

type Reply<T> = T & { error?: string; retry_after_seconds?: number; scope?: string; comment?: CommentOut };

const send = <T = Record<string, unknown>>(who: SignedIn, path: string, method = "GET", body?: unknown) =>
  callJson<Reply<T>>(path, { method, token: who.token, device: who.device, ...(body === undefined ? {} : { body }) });

const roomFor = (pageId: string) => env.PAGE_ROOM.get(env.PAGE_ROOM.idFromName(pageId));

const ANCHOR = { exact: "hello", prefix: "# Plan\n\n", suffix: "", start_utf16: 8, end_utf16: 13 };

interface World {
  org: Org;
  pageId: string;
  artifactId: string;
  /** Registered the team page: the agent's person. */
  owner: Person;
  viewer: Person;
  commenter: Person;
  editor: Person;
  stranger: Person;
}

async function world(): Promise<World> {
  const org = await fixture.organization();
  const pageId = newPageId();
  expect((await pushPage(org.teamAdmin, pageId, org.teamA, [await wireUpdate(new Page().type("# Plan\n\nhello world"))])).status).toBe(200);
  const made = await send<{ artifact: { id: string } }>(org.teamAdmin, `/v1/pages/${pageId}/artifact`, "POST");
  expect(made.status).toBe(201);
  const artifactId = made.body.artifact.id;
  const viewer = org.member;
  const commenter = await fixture.person("commenter");
  const editor = await fixture.person("editor");
  const stranger = await fixture.person("stranger");
  for (const who of [commenter, editor]) {
    await env.DB.prepare("INSERT INTO memberships (owner_id, person_id, role, source, created_at) VALUES (?, ?, 'member', 'manual', ?)")
      .bind(org.ownerId, who.sub, new Date().toISOString())
      .run();
  }
  for (const [who, role] of [
    [viewer, "viewer"],
    [commenter, "commenter"],
    [editor, "editor"],
  ] as const) {
    const granted = await send(org.teamAdmin, `/v1/artifacts/${artifactId}/grants/person/${encodeURIComponent(who.sub)}`, "PUT", { role });
    expect(granted.status, JSON.stringify(granted.body)).toBe(200);
  }
  return { org, pageId, artifactId, owner: org.teamAdmin, viewer, commenter, editor, stranger };
}

const comments = (w: World, who: SignedIn) => send<Listed>(who, `/v1/pages/${w.pageId}/comments`);
const add = (w: World, who: SignedIn, body: Record<string, unknown>) =>
  send<{ comment: CommentOut; dispatch: DispatchOut | null }>(who, `/v1/pages/${w.pageId}/comments`, "POST", body);
const claim = (w: World, who: SignedIn, id: string) =>
  send<{ dispatch: DispatchOut; claim_token: string }>(who, `/v1/pages/${w.pageId}/dispatches/${id}:claim`, "POST", {});

async function setPolicy(org: Org, patch: Record<string, unknown>) {
  const answer = await send(org.owner, `/v1/organizations/${org.id}/policy`, "PATCH", patch);
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
}

async function sql<T>(pageId: string, run: (sql: SqlStorage) => T): Promise<T> {
  return runInDurableObject(roomFor(pageId), (_room, state) => run(state.storage.sql));
}

describe("roles", () => {
  it("lets a viewer read, a commenter write their own, and an editor or owner resolve any and ask the agent", async () => {
    const w = await world();
    expect((await comments(w, w.stranger)).status).toBe(404);
    expect((await add(w, w.stranger, { body: "hi" })).status).toBe(404);

    const viewed = await comments(w, w.viewer);
    expect(viewed.status).toBe(200);
    expect(viewed.body).toMatchObject({ role: "viewer", can_comment: false, can_resolve_any: false, can_send_to_agent: false });
    expect((await add(w, w.viewer, { body: "hi" })).status).toBe(403);

    const mine = await add(w, w.commenter, { body: "Is this right?", anchor: ANCHOR });
    expect(mine.status, JSON.stringify(mine.body)).toBe(201);
    const threadId = mine.body.comment.thread_id;
    expect(mine.body.comment).toMatchObject({ author_person_id: w.commenter.sub, actor: "person", mine: true, parent_id: null });
    const reply = await add(w, w.viewer, { body: "no", thread_id: threadId });
    expect(reply.status).toBe(403);
    const editorReply = await add(w, w.editor, { body: "Yes, it is.", thread_id: threadId });
    expect(editorReply.status).toBe(201);
    expect(editorReply.body.comment.parent_id).toBe(threadId);

    // The commenter edits and deletes only their own.
    const editPath = (id: string) => `/v1/pages/${w.pageId}/comments/${id}`;
    expect((await send(w.commenter, editPath(editorReply.body.comment.id), "PATCH", { body: "x" })).status).toBe(403);
    expect((await send(w.commenter, editPath(threadId), "PATCH", { body: "Is this right now?" })).status).toBe(200);
    expect((await send(w.commenter, editPath(editorReply.body.comment.id), "DELETE")).status).toBe(403);

    // Resolve: the commenter their own thread; not someone else's; the editor any.
    const other = await add(w, w.editor, { body: "Another point" });
    const resolve = (who: SignedIn, id: string, resolved: boolean) => send(who, `/v1/pages/${w.pageId}/comments/${id}/resolve`, "POST", { resolved });
    expect((await resolve(w.commenter, other.body.comment.thread_id, true)).status).toBe(403);
    expect((await resolve(w.commenter, threadId, true)).status).toBe(200);
    expect((await resolve(w.editor, threadId, false)).status).toBe(200);
    expect((await resolve(w.owner, other.body.comment.thread_id, true)).status).toBe(200);

    // Asking the agent: editor and owner only.
    const dispatchPath = `/v1/pages/${w.pageId}/comments/${threadId}/dispatch`;
    expect((await send(w.commenter, dispatchPath, "POST", {})).status).toBe(403);
    expect((await add(w, w.commenter, { body: "agent?", send_to_agent: true })).status).toBe(403);
    const asked = await send<{ dispatch: DispatchOut }>(w.editor, dispatchPath, "POST", {});
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    expect(asked.body.dispatch).toMatchObject({ status: "queued", requested_by: w.editor.sub, waiting_for_owner: true, waiting_for_you: false });

    const listed = await comments(w, w.owner);
    expect(listed.body).toMatchObject({ role: "owner", can_send_to_agent: true, is_agent_person: true, agent_comments: "owner_approve" });
    const thread = listed.body.threads.find((entry) => entry.thread_id === threadId);
    expect(thread?.anchor).toMatchObject(ANCHOR);
    expect(thread?.comments.map((comment) => comment.body)).toEqual(["Is this right now?", "Yes, it is."]);
    expect(thread?.dispatch).toMatchObject({ status: "queued", waiting_for_you: true });
    const resolved = listed.body.threads.find((entry) => entry.thread_id === other.body.comment.thread_id);
    expect(resolved?.resolved).toBe(true);

    // The commenter deletes their own root; the thread stays for its reply.
    expect((await send(w.commenter, editPath(threadId), "DELETE")).status).toBe(200);
    const after = await comments(w, w.viewer);
    const kept = after.body.threads.find((entry) => entry.thread_id === threadId);
    expect(kept?.comments[0]).toMatchObject({ deleted: true, body: "" });
  });

  it("takes the author and actor from the caller only", async () => {
    const w = await world();
    expect((await add(w, w.editor, { body: "x", author_person_id: w.owner.sub })).status).toBe(400);
    expect((await add(w, w.editor, { body: "x", actor: "agent:claude" })).status).toBe(403);
    expect((await add(w, w.owner, { body: "x", actor: "system" })).status).toBe(400);
    const agent = await add(w, w.owner, { body: "From my agent", actor: "agent:claude" });
    expect(agent.status).toBe(201);
    expect(agent.body.comment).toMatchObject({ actor: "agent:claude", author_person_id: w.owner.sub });
    expect(agent.body.comment.label).toMatch(/^Claude via /);
  });
});

describe("caps and input", () => {
  it("refuses bodies past 4,000 characters, bad anchors, and threads past their caps", async () => {
    const w = await world();
    expect((await add(w, w.editor, { body: "" })).status).toBe(400);
    expect((await add(w, w.editor, { body: "   " })).status).toBe(400);
    expect((await add(w, w.editor, { body: "a".repeat(COMMENT_LIMITS.maxBodyChars + 1) })).status).toBe(400);
    expect((await add(w, w.editor, { body: "a".repeat(COMMENT_LIMITS.maxBodyChars) })).status).toBe(201);
    expect((await add(w, w.editor, { body: "bell\u0007" })).status).toBe(400);
    expect((await add(w, w.editor, { body: "x", anchor: { ...ANCHOR, exact: "" } })).status).toBe(400);
    expect((await add(w, w.editor, { body: "x", anchor: { ...ANCHOR, exact: "e".repeat(501) } })).status).toBe(400);
    expect((await add(w, w.editor, { body: "x", anchor: { ...ANCHOR, prefix: "p".repeat(33) } })).status).toBe(400);
    expect((await add(w, w.editor, { body: "x", anchor: { ...ANCHOR, start_utf16: 9, end_utf16: 2 } })).status).toBe(400);
    expect((await add(w, w.editor, { body: "x", anchor: ANCHOR, yjs_start: "AAE=" })).status).toBe(400);
    expect((await add(w, w.editor, { body: "x", anchor: ANCHOR, yjs_start: "A".repeat(400), yjs_end: "AAE=" })).status).toBe(400);
    const sticky = await add(w, w.editor, { body: "x", anchor: ANCHOR, yjs_start: "AAE=", yjs_end: "AAI=" });
    expect(sticky.status).toBe(201);

    // 200 replies a thread.
    const root = sticky.body.comment;
    await sql(w.pageId, (db) => {
      const at = new Date().toISOString();
      for (let i = 0; i < COMMENT_LIMITS.maxRepliesPerThread; i += 1) {
        db.exec(
          "INSERT INTO comments (id, thread_id, parent_id, body, author_person_id, actor, created_at, updated_at) VALUES (?, ?, ?, 'r', ?, 'person', ?, ?)",
          crypto.randomUUID(),
          root.thread_id,
          root.id,
          w.editor.sub,
          at,
          at,
        );
      }
    });
    const full = await add(w, w.editor, { body: "one more", thread_id: root.thread_id });
    expect(full).toMatchObject({ status: 409, body: { error: "thread_full" } });

    // 1,000 open threads a page.
    await sql(w.pageId, (db) => {
      const at = new Date().toISOString();
      for (let i = 0; i < COMMENT_LIMITS.maxOpenThreads; i += 1) {
        const id = crypto.randomUUID();
        db.exec(
          "INSERT INTO comments (id, thread_id, parent_id, body, author_person_id, actor, created_at, updated_at) VALUES (?, ?, NULL, 't', ?, 'person', ?, ?)",
          id,
          id,
          w.editor.sub,
          at,
          at,
        );
      }
    });
    expect(await add(w, w.editor, { body: "too many" })).toMatchObject({ status: 409, body: { error: "too_many_threads" } });
  });

  it("keeps mentions of readers and turns anyone else's into plain text", async () => {
    const w = await world();
    const body = `Ask @[Vee](person:${w.viewer.sub}) and @[Stranger](person:${w.stranger.sub}) and @[Me](person:${w.editor.sub})`;
    const added = await add(w, w.editor, { body });
    expect(added.status).toBe(201);
    expect(added.body.comment.body).toBe(`Ask @[Vee](person:${w.viewer.sub}) and @Stranger and @[Me](person:${w.editor.sub})`);
  });
});

describe("the phone push", () => {
  it("tells a mentioned reader with a paired phone who mentioned them, never what they wrote", async () => {
    const w = await world();
    const pairing = await send<{ hub: string; code: string }>(w.viewer, "/v1/companions/pairings", "POST");
    expect(pairing.status).toBe(201);
    const token = "a1".repeat(32);
    const phone = await callJson("/v1/companion/pair", {
      method: "POST",
      body: {
        hub: pairing.body.hub,
        code: pairing.body.code,
        name: "Phone",
        platform: "ios",
        model: "iPhone17,1",
        app_version: "1.0",
        apns_token: token,
        apns_environment: "production",
      },
    });
    expect(phone.status).toBe(201);
    const secret = "the merger closes on Friday";
    const added = await add(w, w.editor, { body: `@[Vee](person:${w.viewer.sub}) ${secret}` });
    expect(added.status).toBe(201);
    for (let i = 0; i < 100 && apnsSent.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(apnsSent).toHaveLength(1);
    const push = apnsSent[0];
    expect(push?.token).toBe(token);
    expect(JSON.stringify(push?.body)).not.toContain("merger");
    expect(JSON.stringify(push?.body)).not.toContain(secret);
    expect(push?.body.aps.alert).toMatchObject({ body: expect.stringMatching(/ mentioned you$/) });
    expect(push?.body.bridge).toEqual({ kind: "mention", page_id: w.pageId, thread_id: added.body.comment.thread_id, comment_id: added.body.comment.id });
  });
});

describe("agent requests", () => {
  it("caps a teammate at 10 an hour with the comment saved, and does not count the agent's own person", async () => {
    const w = await world();
    for (let i = 0; i < COMMENT_LIMITS.dispatchesPerHourPerRequester; i += 1) {
      const asked = await add(w, w.editor, { body: `q${i}`, send_to_agent: true });
      expect(asked.status, JSON.stringify(asked.body)).toBe(201);
      expect(asked.body.dispatch?.status).toBe("queued");
    }
    const over = await add(w, w.editor, { body: "one too many", send_to_agent: true });
    expect(over.status).toBe(429);
    expect(over.body).toMatchObject({ error: "dispatch_rate_limited", scope: "requester" });
    expect(over.body.retry_after_seconds).toBeGreaterThan(0);
    expect(over.body.retry_after_seconds).toBeLessThanOrEqual(3600);
    const saved = (await comments(w, w.owner)).body.threads.find((thread) => thread.thread_id === over.body.comment?.thread_id);
    expect(saved?.comments[0]?.body).toBe("one too many");
    expect(saved?.dispatch).toBeNull();

    for (let i = 0; i < 15; i += 1) {
      expect((await add(w, w.owner, { body: `mine ${i}`, send_to_agent: true })).status).toBe(201);
    }
    const count = await sql(w.pageId, (db) => db.exec<{ n: number }>("SELECT count(*) AS n FROM agent_dispatches").one().n);
    expect(count).toBe(25);
  });

  it("caps a page at 60 an hour across teammates", async () => {
    const w = await world();
    const seed = await add(w, w.editor, { body: "seed" });
    await sql(w.pageId, (db) => {
      const at = new Date().toISOString();
      for (let i = 0; i < COMMENT_LIMITS.dispatchesPerHourPerPage; i += 1) {
        db.exec(
          `INSERT INTO agent_dispatches (id, thread_id, comment_id, requested_by_person_id, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'failed', ?, ?)`,
          crypto.randomUUID(),
          seed.body.comment.thread_id,
          seed.body.comment.id,
          `someone_${i}`,
          at,
          at,
        );
      }
    });
    const over = await add(w, w.editor, { body: "page is busy", send_to_agent: true });
    expect(over).toMatchObject({ status: 429, body: { error: "dispatch_rate_limited", scope: "page" } });
    expect((await add(w, w.owner, { body: "the owner still may", send_to_agent: true })).status).toBe(201);
  });

  it("follows the organization's policy: off refuses a teammate, not the agent's person", async () => {
    const w = await world();
    await setPolicy(w.org, { artifact_agent_comments: "off" });
    const refused = await add(w, w.editor, { body: "agent?", send_to_agent: true });
    expect(refused).toMatchObject({ status: 403, body: { error: "policy_refused" } });
    expect((await comments(w, w.editor)).body.can_send_to_agent).toBe(false);
    expect((await add(w, w.owner, { body: "mine", send_to_agent: true })).status).toBe(201);
    await setPolicy(w.org, { artifact_agent_comments: "page_only", artifact_agent_publish: "off" });
    expect((await add(w, w.owner, { body: "mine again", send_to_agent: true })).status).toBe(403);
    const pageOnly = await add(w, w.editor, { body: "agent now?", send_to_agent: true });
    expect(pageOnly.status).toBe(201);
    expect(pageOnly.body.dispatch).toMatchObject({ waiting_for_owner: false });
  });

  it("gives one claim to one winner, hands an expired lease on, and stops after three attempts", async () => {
    const w = await world();
    const asked = await add(w, w.editor, { body: "agent?", send_to_agent: true });
    const id = asked.body.dispatch?.id ?? "";
    expect((await claim(w, w.editor, id)).status).toBe(403);
    const both = await Promise.all([claim(w, w.owner, id), claim(w, w.owner, id)]);
    expect(both.map((answer) => answer.status).toSorted()).toEqual([200, 409]);
    expect(both.find((answer) => answer.status === 409)?.body.error).toBe("already_claimed");
    const winner = both.find((answer) => answer.status === 200);
    expect(winner?.body.claim_token).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(winner?.body.dispatch).toMatchObject({ status: "claimed", attempts: 1 });
    // The token is stored only hashed.
    const stored = await sql(w.pageId, (db) => db.exec<{ claim_token: string }>("SELECT claim_token FROM agent_dispatches WHERE id = ?", id).one().claim_token);
    expect(stored).not.toBe(winner?.body.claim_token);

    const expireLease = () => sql(w.pageId, (db) => db.exec("UPDATE agent_dispatches SET lease_expires_at = ? WHERE id = ?", new Date(Date.now() - 1000).toISOString(), id));
    await expireLease();
    const second = await claim(w, w.owner, id);
    expect(second.body.dispatch).toMatchObject({ status: "claimed", attempts: 2 });
    // The old holder's token no longer works.
    const stale = await send(w.owner, `/v1/pages/${w.pageId}/dispatches/${id}:heartbeat`, "POST", { claim_token: winner?.body.claim_token });
    expect(stale).toMatchObject({ status: 409, body: { error: "claim_lost" } });
    await expireLease();
    expect((await claim(w, w.owner, id)).body.dispatch).toMatchObject({ attempts: 3 });
    await expireLease();
    expect(await claim(w, w.owner, id)).toMatchObject({ status: 409, body: { error: "attempts_exhausted" } });
    const after = (await comments(w, w.owner)).body.threads.find((thread) => thread.dispatch?.id === id);
    expect(after?.dispatch).toMatchObject({ status: "failed", error_code: "attempts_exhausted" });
  });

  it("heartbeats, replies once under the claim, and finishes or dismisses", async () => {
    const w = await world();
    const asked = await add(w, w.editor, { body: "summarize?", send_to_agent: true });
    const id = asked.body.dispatch?.id ?? "";
    const claimed = await claim(w, w.owner, id);
    const token = claimed.body.claim_token;
    const beat = await send<{ dispatch: { status: string; lease_expires_at: string } }>(w.owner, `/v1/pages/${w.pageId}/dispatches/${id}:heartbeat`, "POST", { claim_token: token });
    expect(beat.status).toBe(200);
    expect(beat.body.dispatch.status).toBe("running");
    expect(Date.parse(beat.body.dispatch.lease_expires_at)).toBeGreaterThan(Date.now() + 100_000);

    // Only the agent's person replies under a claim.
    expect((await add(w, w.editor, { body: "x", dispatch_id: id, claim_token: token })).status).toBe(403);
    expect((await add(w, w.owner, { body: "x", dispatch_id: id, claim_token: "z".repeat(32) })).status).toBe(409);
    const reply = { body: "Here is the summary.", actor: "agent:claude", dispatch_id: id, claim_token: token };
    const first = await add(w, w.owner, reply);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.comment).toMatchObject({ actor: "agent:claude", parent_id: asked.body.comment.id, thread_id: asked.body.comment.thread_id });
    expect(first.body.dispatch).toMatchObject({ status: "replied", reply_comment_id: first.body.comment.id });
    const retry = await add(w, w.owner, reply);
    expect(retry.status).toBe(201);
    expect(retry.body.comment.id).toBe(first.body.comment.id);
    const thread = (await comments(w, w.owner)).body.threads.find((entry) => entry.thread_id === asked.body.comment.thread_id);
    expect(thread?.comments).toHaveLength(2);

    // Finish with the token.
    const failing = await add(w, w.editor, { body: "another", send_to_agent: true });
    const failingId = failing.body.dispatch?.id ?? "";
    const failingClaim = await claim(w, w.owner, failingId);
    const finished = await send(w.owner, `/v1/pages/${w.pageId}/dispatches/${failingId}:finish`, "POST", {
      claim_token: failingClaim.body.claim_token,
      status: "failed",
      error_code: "model_error",
    });
    expect(finished).toMatchObject({ status: 200, body: { dispatch: { status: "failed", error_code: "model_error" } } });

    // Dismiss: the agent's person cancels a queued request with no token; no one else may.
    const dismissed = await add(w, w.editor, { body: "and another", send_to_agent: true });
    const dismissedId = dismissed.body.dispatch?.id ?? "";
    const finish = (who: SignedIn, body: Record<string, unknown>) => send(who, `/v1/pages/${w.pageId}/dispatches/${dismissedId}:finish`, "POST", body);
    expect((await finish(w.editor, { status: "canceled" })).status).toBe(403);
    expect((await finish(w.owner, { status: "failed" })).status).toBe(409);
    expect(await finish(w.owner, { status: "canceled" })).toMatchObject({ status: 200, body: { dispatch: { status: "canceled" } } });
  });

  it("reads a request past 24 hours as expired, written lazily with no alarm", async () => {
    const w = await world();
    const asked = await add(w, w.editor, { body: "old", send_to_agent: true });
    const id = asked.body.dispatch?.id ?? "";
    await runInDurableObject(roomFor(w.pageId), async (_room, state) => {
      state.storage.sql.exec("UPDATE agent_dispatches SET created_at = ? WHERE id = ?", new Date(Date.now() - 25 * 3600_000).toISOString(), id);
      await state.storage.deleteAlarm();
    });
    const listed = await comments(w, w.owner);
    expect(listed.body.threads.find((thread) => thread.dispatch?.id === id)?.dispatch?.status).toBe("expired");
    expect(await claim(w, w.owner, id)).toMatchObject({ status: 409, body: { error: "dispatch_expired" } });
    const alarm = await runInDurableObject(roomFor(w.pageId), (_room, state) => state.storage.getAlarm());
    expect(alarm).toBeNull();
  });

  it("puts the open count in the owner's feed without moving the head, and lists open requests to the agent's person only", async () => {
    const w = await world();
    const before = await changes(w.owner, w.org.teamA);
    const row = (body: typeof before.body) => body.changes.find((change) => change.page_id === w.pageId) as (typeof before.body.changes)[number] & { pending_dispatches: number };
    expect(row(before.body)).toMatchObject({ head_seq: 1, pending_dispatches: 0 });

    const asked = await add(w, w.editor, { body: "q", send_to_agent: true });
    const moved = await changes(w.owner, w.org.teamA, before.body.feed_seq);
    expect(row(moved.body)).toMatchObject({ head_seq: 1, pending_dispatches: 1 });

    expect((await send(w.editor, `/v1/pages/${w.pageId}/dispatches`)).status).toBe(403);
    const open = await send<{ dispatches: DispatchOut[]; agent_comments: string }>(w.owner, `/v1/pages/${w.pageId}/dispatches`);
    expect(open.body.dispatches.map((dispatch) => dispatch.id)).toEqual([asked.body.dispatch?.id]);
    // The agent's turn is told who asked, at what role, and that it waits.
    expect(open.body.dispatches[0]).toMatchObject({ requested_by: w.editor.sub, requested_by_role: "editor", waiting_for_owner: true, waiting_for_you: true });
    expect(open.body.agent_comments).toBe("owner_approve");

    const id = asked.body.dispatch?.id ?? "";
    expect((await send(w.owner, `/v1/pages/${w.pageId}/dispatches/${id}:finish`, "POST", { status: "canceled" })).status).toBe(200);
    const cleared = await changes(w.owner, w.org.teamA, moved.body.feed_seq);
    expect(row(cleared.body)).toMatchObject({ head_seq: 1, pending_dispatches: 0 });
  });
});

describe("live sockets", () => {
  it("hear comments_changed for every thread change", async () => {
    const w = await world();
    const upgraded = await call(`/v1/pages/${w.pageId}/ws`, { token: w.owner.token, device: w.owner.device, headers: { upgrade: "websocket" } });
    expect(upgraded.status).toBe(101);
    const ws = upgraded.webSocket;
    if (!ws) throw new Error("no socket");
    ws.accept();
    const frames: Frame[] = [];
    let order = Promise.resolve();
    ws.addEventListener("message", (event) => {
      const data = event.data as string | ArrayBuffer | Blob;
      order = order.then(async () => {
        if (typeof data === "string") return;
        const frame = decodeFrame(data instanceof Blob ? await data.arrayBuffer() : data);
        if (frame) frames.push(frame);
        return;
      });
    });
    const added = await add(w, w.commenter, { body: "hello" });
    await send(w.editor, `/v1/pages/${w.pageId}/comments/${added.body.comment.thread_id}/resolve`, "POST", { resolved: true });
    for (let i = 0; i < 100 && frames.length < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(frames.filter((frame) => frame.kind === KIND.commentsChanged).map((frame) => frame.header.threadId)).toEqual([
      added.body.comment.thread_id,
      added.body.comment.thread_id,
    ]);
    ws.close(1000);
  });
});
