/**
 * A6: calls an agent makes for a person. Bridge marks them `x-bridge-agent`;
 * the organization's `artifact_agent_publish` then decides: `off` refuses
 * them, `always_ask` refuses them without `x-bridge-agent-approved: 1`, and
 * any widening by an agent needs that approval whatever the policy. A
 * person's own calls are untouched.
 */
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../src/bytes";
import { callJson, FakeWorkOS, makeKey, type SignedIn, type SigningKey } from "./helpers";
import { orgFixture, type Org } from "./org-fixture";
import { newPageId, Page, pushPage, wireUpdate } from "./pages-fixture";
import { WorkosDirectoryFake } from "./workos-fake";

let key: SigningKey;
const fixture = orgFixture(() => key);

beforeAll(async () => {
  key = await makeKey("agent-key");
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
  public_link_role: string | null;
  grants: { principal_kind: string; principal_id: string; role: string }[];
}
type Reply = { artifact: ArtifactBody; error?: string; version?: { actor: string } };

const AGENT = { "x-bridge-agent": "claude" };
const APPROVED = { "x-bridge-agent": "claude", "x-bridge-agent-approved": "1" };

function send(who: SignedIn, path: string, method: string, body?: unknown, headers: Record<string, string> = {}) {
  return callJson<Reply>(path, { method, token: who.token, device: who.device, headers, ...(body === undefined ? {} : { body }) });
}

async function page(who: SignedIn, ownerId: string): Promise<string> {
  const pageId = newPageId();
  expect((await pushPage(who, pageId, ownerId, [await wireUpdate(new Page().type("# Plan\n\nhello"))])).status).toBe(200);
  return pageId;
}

async function artifactFor(who: SignedIn, ownerId: string, headers: Record<string, string> = {}) {
  return send(who, `/v1/pages/${await page(who, ownerId)}/artifact`, "POST", undefined, headers);
}

async function setPolicy(org: Org, patch: Record<string, unknown>) {
  const answer = await send(org.owner, `/v1/organizations/${org.id}/policy`, "PATCH", patch);
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
}

async function putVersion(who: SignedIn, artifactId: string, headers: Record<string, string>) {
  const bytes = new TextEncoder().encode(JSON.stringify({ databases: [], features: [], images: [], markdown: "# Plan", schema: 1, title: "Plan" }));
  const hash = await sha256Hex(bytes);
  const response = await exports.default.fetch(
    new Request(`https://cloud.test/v1/artifacts/${artifactId}/versions/${hash}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${who.token}`,
        "x-bridge-device": who.device,
        "content-type": "application/json",
        "x-bridge-room-seq": "1",
        "x-bridge-title": "Plan",
        "x-bridge-summary": "hello",
        ...headers,
      },
      body: bytes,
    }),
  );
  return { status: response.status, body: (await response.json()) as Reply };
}

const grantMember = (org: Org, artifactId: string, headers: Record<string, string>) =>
  send(org.teamAdmin, `/v1/artifacts/${artifactId}/share`, "POST", { grants: [{ principal_kind: "person", principal_id: org.member.sub, role: "viewer" }] }, headers);
const removeMember = (org: Org, artifactId: string, headers: Record<string, string>) =>
  send(org.teamAdmin, `/v1/artifacts/${artifactId}/share`, "POST", { remove_grants: [{ principal_kind: "person", principal_id: org.member.sub }] }, headers);

describe("agent calls under the default policy (ask)", () => {
  it("publish and narrow, but never widen without the person's approval", async () => {
    const org = await fixture.organization();
    const made = await artifactFor(org.teamAdmin, org.teamA, AGENT);
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const id = made.body.artifact.id;
    const put = await putVersion(org.teamAdmin, id, { ...AGENT, "x-bridge-actor": "person" });
    expect(put.status, JSON.stringify(put.body)).toBe(201);
    // An agent call cannot spoof a person actor on upload.
    expect(put.body.version?.actor).toBe("agent:claude");

    const widening = await grantMember(org, id, AGENT);
    expect(widening.status).toBe(403);
    expect(widening.body.error).toBe("policy_agent_publish_needs_approval");
    expect((await send(org.teamAdmin, `/v1/artifacts/${id}`, "GET")).body.artifact.grants.some((row) => row.principal_id === org.member.sub)).toBe(false);

    expect((await grantMember(org, id, APPROVED)).status).toBe(200);
    expect((await removeMember(org, id, AGENT)).status).toBe(200);
  });

  it("holds a personal artifact, which no organization governs, to the same widening rule", async () => {
    const owner = await fixture.person("solo-agent");
    const made = await artifactFor(owner, owner.ownerId, AGENT);
    expect(made.status).toBe(201);
    const id = made.body.artifact.id;
    const link = await send(owner, `/v1/artifacts/${id}`, "PATCH", { public_link_role: "viewer" }, AGENT);
    expect(link.body.error).toBe("policy_agent_publish_needs_approval");
    expect((await send(owner, `/v1/artifacts/${id}`, "PATCH", { public_link_role: "viewer" }, APPROVED)).status).toBe(200);
    // A new link reaches no one new: an agent may reset it without the card.
    expect((await send(owner, `/v1/artifacts/${id}/link:reset`, "POST", {}, AGENT)).status).toBe(200);
    expect((await send(owner, `/v1/artifacts/${id}`, "PATCH", { public_link_role: null }, AGENT)).status).toBe(200);
  });

  it("leaves a person's own calls alone", async () => {
    const org = await fixture.organization();
    const made = await artifactFor(org.teamAdmin, org.teamA);
    expect((await grantMember(org, made.body.artifact.id, {})).status).toBe(200);
  });
});

describe("artifact_agent_publish", () => {
  it("off refuses every agent call, a person's still run", async () => {
    const org = await fixture.organization();
    const made = await artifactFor(org.teamAdmin, org.teamA);
    const id = made.body.artifact.id;
    await setPolicy(org, { artifact_agent_publish: "off" });
    const cases: [string, Promise<{ status: number; body: Reply }>][] = [
      ["first publish", artifactFor(org.teamAdmin, org.teamA, APPROVED)],
      ["version", putVersion(org.teamAdmin, id, { ...APPROVED, "x-bridge-actor": "agent:claude" })],
      ["narrowing share", removeMember(org, id, APPROVED)],
      ["current", send(org.teamAdmin, `/v1/artifacts/${id}/current`, "POST", { hash: "a".repeat(64), mode: "manual" }, APPROVED)],
      ["unpublish", send(org.teamAdmin, `/v1/artifacts/${id}/unpublish`, "POST", {}, APPROVED)],
      ["delete", send(org.teamAdmin, `/v1/artifacts/${id}`, "DELETE", undefined, APPROVED)],
      ["delete version", send(org.teamAdmin, `/v1/artifacts/${id}/versions/${"a".repeat(64)}`, "DELETE", undefined, APPROVED)],
    ];
    for (const [name, pending] of cases) {
      const answer = await pending;
      expect(answer.status, name).toBe(403);
      expect(answer.body.error, name).toBe("policy_agent_publish_off");
    }
    expect((await grantMember(org, id, {})).status).toBe(200);
  });

  it("always_ask refuses an unapproved agent call, even a narrowing one", async () => {
    const org = await fixture.organization();
    const made = await artifactFor(org.teamAdmin, org.teamA);
    const id = made.body.artifact.id;
    await setPolicy(org, { artifact_agent_publish: "always_ask" });
    const refused = await removeMember(org, id, AGENT);
    expect(refused.status).toBe(403);
    expect(refused.body.error).toBe("policy_agent_publish_needs_approval");
    expect((await artifactFor(org.teamAdmin, org.teamA, AGENT)).body.error).toBe("policy_agent_publish_needs_approval");
    expect((await send(org.teamAdmin, `/v1/artifacts/${id}/unpublish`, "POST", {}, AGENT)).body.error).toBe("policy_agent_publish_needs_approval");
    expect((await send(org.teamAdmin, `/v1/artifacts/${id}`, "DELETE", undefined, AGENT)).body.error).toBe("policy_agent_publish_needs_approval");
    expect((await send(org.teamAdmin, `/v1/artifacts/${id}/versions/${"a".repeat(64)}`, "DELETE", undefined, AGENT)).body.error).toBe("policy_agent_publish_needs_approval");
    expect((await removeMember(org, id, APPROVED)).status).toBe(200);
    expect((await artifactFor(org.teamAdmin, org.teamA, APPROVED)).status).toBe(201);
  });

  it("allowed still keeps widening for the person", async () => {
    const org = await fixture.organization();
    await setPolicy(org, { artifact_agent_publish: "allowed" });
    const made = await artifactFor(org.teamAdmin, org.teamA, AGENT);
    expect(made.status).toBe(201);
    expect((await grantMember(org, made.body.artifact.id, AGENT)).body.error).toBe("policy_agent_publish_needs_approval");
    expect((await grantMember(org, made.body.artifact.id, APPROVED)).status).toBe(200);
  });

  it("names no audit row or grant for a refused call", async () => {
    const org = await fixture.organization();
    const made = await artifactFor(org.teamAdmin, org.teamA);
    const id = made.body.artifact.id;
    const before = await env.DB.prepare("SELECT count(*) AS n FROM audit_events WHERE target_id = ?").bind(id).first<{ n: number }>();
    expect((await grantMember(org, id, AGENT)).status).toBe(403);
    const after = await env.DB.prepare("SELECT count(*) AS n FROM audit_events WHERE target_id = ?").bind(id).first<{ n: number }>();
    expect(after?.n).toBe(before?.n);
  });
});
