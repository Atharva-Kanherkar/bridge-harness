/**
 * A5: the app opens a pasted public link through Cloud. The token travels in
 * the body; every refusal is the same 404; a grantee keeps their higher role.
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { call, callJson, FakeWorkOS, makeKey, type SignedIn, type SigningKey } from "./helpers";
import { orgFixture } from "./org-fixture";
import { newPageId, Page, pushPage, wireUpdate } from "./pages-fixture";
import { WorkosDirectoryFake } from "./workos-fake";

let key: SigningKey;
const fixture = orgFixture(() => key);

beforeAll(async () => {
  key = await makeKey("resolve-key");
});

beforeEach(() => {
  const workos = new FakeWorkOS();
  workos.publish("client_test_primary", key);
  workos.install();
  new WorkosDirectoryFake().install(workos);
});

afterEach(() => vi.restoreAllMocks());

interface ArtifactBody {
  id: string;
  viewer_role: string;
  grants: unknown[];
  links: { public_url: string | null };
}

function send<T = { artifact: ArtifactBody }>(who: SignedIn, path: string, method = "GET", body?: unknown) {
  return callJson<T & { error?: string }>(path, { method, token: who.token, device: who.device, ...(body === undefined ? {} : { body }) });
}

const resolve = (who: SignedIn, token: unknown) => send(who, "/v1/artifacts:resolve", "POST", { public_token: token });

const tokenOf = (artifact: ArtifactBody) => (artifact.links.public_url ?? "").split("/p/")[1] ?? "";

/** A published artifact with its public link on; answers its id and token. */
async function publicArtifact(owner: SignedIn): Promise<{ id: string; token: string }> {
  const pageId = newPageId();
  expect((await pushPage(owner, pageId, owner.ownerId, [await wireUpdate(new Page().type("# Plan"))])).status).toBe(200);
  const made = await send(owner, `/v1/pages/${pageId}/artifact`, "POST");
  const id = made.body.artifact.id;
  await env.DB.prepare("UPDATE artifacts SET current_version = ?2 WHERE id = ?1").bind(id, "b".repeat(64)).run();
  const linked = await send(owner, `/v1/artifacts/${id}`, "PATCH", { public_link_role: "viewer" });
  expect(linked.status).toBe(200);
  const token = tokenOf(linked.body.artifact);
  expect(token).toMatch(/^pub_[A-Za-z0-9_-]{43}$/);
  return { id, token };
}

describe("POST /v1/artifacts:resolve", () => {
  it("answers the artifact at least as a viewer, and a grantee or owner at their own role", async () => {
    const owner = await fixture.person("owner");
    const stranger = await fixture.person("stranger");
    const editor = await fixture.person("editor");
    const { id, token } = await publicArtifact(owner);
    const seen = await resolve(stranger, token);
    expect(seen.status).toBe(200);
    expect([seen.body.artifact.id, seen.body.artifact.viewer_role, seen.body.artifact.grants]).toEqual([id, "viewer", []]);
    expect(seen.body.artifact.links.public_url).toBeNull();
    await env.DB.prepare(
      "INSERT INTO artifact_grants (artifact_id, principal_kind, principal_id, role, granted_by, granted_at) VALUES (?1, 'person', ?2, 'editor', ?3, ?4)",
    )
      .bind(id, editor.sub, owner.sub, new Date().toISOString())
      .run();
    expect((await resolve(editor, token)).body.artifact.viewer_role).toBe("editor");
    expect((await resolve(owner, token)).body.artifact.viewer_role).toBe("owner");
  });

  it("answers one uniform 404 for every link that opens nothing", async () => {
    const owner = await fixture.person("refusals");
    const reader = await fixture.person("reader");
    const bodies: string[] = [];
    const refused = async (token: unknown, why: string) => {
      const answer = await resolve(reader, token);
      expect(answer.status, why).toBe(404);
      bodies.push(JSON.stringify(answer.body));
    };
    await refused("pub_short", "bad shape");
    await refused(`pub_${"A".repeat(43)}`, "unknown");

    const reset = await publicArtifact(owner);
    expect((await send(owner, `/v1/artifacts/${reset.id}/link:reset`, "POST")).status).toBe(200);
    await refused(reset.token, "reset");

    const off = await publicArtifact(owner);
    expect((await send(owner, `/v1/artifacts/${off.id}`, "PATCH", { public_link_role: null })).status).toBe(200);
    await refused(off.token, "off");

    const taken = await publicArtifact(owner);
    await env.DB.prepare("UPDATE artifacts SET takedown_at = ?2, takedown_reason = 'x' WHERE id = ?1").bind(taken.id, new Date().toISOString()).run();
    await refused(taken.token, "takedown");

    const unpublished = await publicArtifact(owner);
    await env.DB.prepare("UPDATE artifacts SET current_version = NULL WHERE id = ?1").bind(unpublished.id).run();
    await refused(unpublished.token, "unpublished");

    const deleted = await publicArtifact(owner);
    expect((await send(owner, `/v1/artifacts/${deleted.id}`, "DELETE")).status).toBe(200);
    await refused(deleted.token, "deleted");

    // A link the governing organization's policy no longer allows.
    const org = await fixture.organization();
    const governed = await publicArtifact(org.teamAdmin);
    await env.DB.prepare("UPDATE owners SET org_id = ?2 WHERE id = ?1").bind(org.teamAdmin.ownerId, org.id).run();
    const policy = await send(org.owner, `/v1/organizations/${org.id}/policy`, "PATCH", { artifact_audiences: ["team", "organization"] });
    expect(policy.status, JSON.stringify(policy.body)).toBe(200);
    await refused(governed.token, "suspended");

    expect(new Set(bodies).size).toBe(1);
  });

  it("never writes the token to a log line", async () => {
    const owner = await fixture.person("quiet");
    const { token } = await publicArtifact(owner);
    const lines: string[] = [];
    for (const method of ["log", "info", "warn", "error"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(" "));
      });
    }
    expect((await resolve(owner, token)).status).toBe(200);
    // The last character carries 4 bits, so it is "A" one time in 16: change it, never keep it.
    expect((await resolve(owner, `${token.slice(0, -1)}${token.endsWith("A") ? "E" : "A"}`)).status).toBe(404);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join("\n")).not.toContain(token.slice(4));
    expect(lines.join("\n")).not.toContain(token.slice(4, -1));
  });

  it("refuses a body that is not exactly {public_token}", async () => {
    const who = await fixture.person("body");
    expect((await resolve(who, 7)).status).toBe(400);
    expect((await send(who, "/v1/artifacts:resolve", "POST", { public_token: "x", extra: 1 })).status).toBe(400);
    const raw = await call("/v1/artifacts:resolve", { method: "POST", token: who.token, device: who.device, headers: { "content-type": "text/plain" } });
    expect(raw.status).toBe(415);
  });
});
