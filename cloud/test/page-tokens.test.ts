/**
 * A6: page tokens for cloud sandbox agents. A person who edits a page mints
 * one for a harness; it reads and writes that page's updates and images and
 * nothing else, lives at most an hour, and stops at once when it is revoked,
 * the minter loses the page, sharing or policy changes, or the page is taken
 * down.
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { signPageToken } from "../src/page-tokens";
import { call, callJson, FakeWorkOS, makeKey, type SignedIn, type SigningKey } from "./helpers";
import { join, orgFixture, type Org } from "./org-fixture";
import { newPageId, Page, pushPage, wireUpdate, type PullReply, type PushReply } from "./pages-fixture";
import { WorkosDirectoryFake } from "./workos-fake";

let key: SigningKey;
const fixture = orgFixture(() => key);

beforeAll(async () => {
  key = await makeKey("page-token-key");
});

beforeEach(() => {
  const workos = new FakeWorkOS();
  workos.publish("client_test_primary", key);
  workos.install();
  new WorkosDirectoryFake().install(workos);
});

afterEach(() => vi.restoreAllMocks());

interface Minted {
  token: string;
  jti: string;
  expires_at: string;
  error?: string;
}

async function page(who: SignedIn, ownerId: string): Promise<string> {
  const pageId = newPageId();
  expect((await pushPage(who, pageId, ownerId, [await wireUpdate(new Page().type("# Plan\n\nhello"))])).status).toBe(200);
  return pageId;
}

function mint(who: SignedIn, pageId: string, body: Record<string, unknown> = { harness: "claude" }) {
  return callJson<Minted>(`/v1/pages/${pageId}/tokens`, { method: "POST", token: who.token, device: who.device, body });
}

async function minted(who: SignedIn, pageId: string): Promise<Minted> {
  const answer = await mint(who, pageId);
  expect(answer.status, JSON.stringify(answer.body)).toBe(201);
  return answer.body;
}

/** A call with the page token alone: no device header, as a sandbox makes it. */
function withToken<T = Record<string, unknown>>(token: string, path: string, method = "GET", body?: unknown) {
  return callJson<T & { error?: string }>(path, { method, token, ...(body === undefined ? {} : { body }) });
}

const pull = (token: string, pageId: string) => withToken<PullReply>(token, `/v1/pages/${pageId}/updates?after=0`);
async function push(token: string, pageId: string, ownerId: string, text = "agent words", actor = "person") {
  return withToken<PushReply>(token, `/v1/pages/${pageId}/updates:push`, "POST", {
    owner_id: ownerId,
    updates: [await wireUpdate(new Page().type(text), actor)],
  });
}

/** A team page the plain member edits, with a token they minted. */
async function teamToken(): Promise<{ org: Org; pageId: string; token: Minted }> {
  const org = await fixture.organization();
  await join(org, org.member, org.teamA);
  const pageId = await page(org.teamAdmin, org.teamA);
  return { org, pageId, token: await minted(org.member, pageId) };
}

async function audits(pageId: string): Promise<string[]> {
  const rows = await env.DB.prepare("SELECT action FROM audit_events WHERE target_kind = 'page' AND target_id = ? ORDER BY rowid")
    .bind(pageId)
    .all<{ action: string }>();
  return rows.results.map((row) => row.action);
}

describe("minting", () => {
  it("gives an editor a one-hour token, audited, and never stores it", async () => {
    const owner = await fixture.person("tok-owner");
    const pageId = await page(owner, owner.ownerId);
    const answer = await minted(owner, pageId);
    expect(answer.token).toMatch(/^pt1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(answer.jti).toMatch(/^ptok_[A-Za-z0-9]{24}$/);
    const ttl = Date.parse(answer.expires_at) - Date.now();
    expect(ttl).toBeGreaterThan(3590_000);
    expect(ttl).toBeLessThanOrEqual(3600_000);
    expect(await audits(pageId)).toEqual(["artifact.token_mint"]);
    const detail = await env.DB.prepare("SELECT detail FROM audit_events WHERE target_id = ?").bind(pageId).first<{ detail: string }>();
    expect(detail?.detail).not.toContain(answer.token);
  });

  it("clamps the TTL to an hour and refuses bad input", async () => {
    const owner = await fixture.person("tok-ttl");
    const pageId = await page(owner, owner.ownerId);
    const long = await mint(owner, pageId, { harness: "codex", ttl_seconds: 86_400 });
    expect(Date.parse(long.body.expires_at) - Date.now()).toBeLessThanOrEqual(3600_000);
    const short = await mint(owner, pageId, { harness: "codex", ttl_seconds: 120 });
    expect(Date.parse(short.body.expires_at) - Date.now()).toBeLessThanOrEqual(120_000);
    expect((await mint(owner, pageId, { harness: "Claude Code" })).status).toBe(400);
    expect((await mint(owner, pageId, { harness: "claude", scopes: ["artifact:share"] })).status).toBe(400);
    expect((await mint(owner, pageId, { harness: "claude", ttl_seconds: -1 })).status).toBe(400);
  });

  it("refuses a viewer, a stranger, a device-less call and an organization that turned agents off", async () => {
    const org = await fixture.organization();
    const pageId = await page(org.teamAdmin, org.teamA);
    // An org-wide member only views a team page they are not in.
    expect((await mint(org.member, pageId)).status).toBe(404);
    const stranger = await fixture.person("tok-stranger");
    expect((await mint(stranger, pageId)).status).toBe(404);
    const noDevice = await callJson(`/v1/pages/${pageId}/tokens`, { method: "POST", token: org.teamAdmin.token, body: { harness: "claude" } });
    expect(noDevice.status).toBe(400);
    await callJson(`/v1/organizations/${org.id}/policy`, { method: "PATCH", token: org.owner.token, device: org.owner.device, body: { artifact_agent_publish: "off" } });
    const off = await mint(org.teamAdmin, pageId);
    expect(off.status).toBe(403);
    expect(off.body.error).toBe("policy_agent_publish_off");
  });

  it("answers 503 without a signing key", async () => {
    const owner = await fixture.person("tok-nokey");
    const pageId = await page(owner, owner.ownerId);
    const saved = env.PAGE_TOKEN_KEY;
    try {
      (env as { PAGE_TOKEN_KEY?: string }).PAGE_TOKEN_KEY = undefined;
      const answer = await mint(owner, pageId);
      expect(answer.status).toBe(503);
      expect(answer.body.error).toBe("tokens_unavailable");
    } finally {
      (env as { PAGE_TOKEN_KEY?: string }).PAGE_TOKEN_KEY = saved;
    }
  });
});

describe("using a token", () => {
  it("reads and writes its own page as the agent, with no device header", async () => {
    const { org, pageId, token } = await teamToken();
    const before = await pull(token.token, pageId);
    expect(before.status, JSON.stringify(before.body)).toBe(200);
    // The body's actor is ignored: the token's is stored.
    const pushed = await push(token.token, pageId, org.teamA, "agent words", "person");
    expect(pushed.status, JSON.stringify(pushed.body)).toBe(200);
    const after = await pull(token.token, pageId);
    const last = after.body.updates?.at(-1);
    expect(last?.actor).toBe("agent:claude");
    expect(last?.person_id).toBe(org.member.sub);
  });

  it("is refused on every other page and every route it was not made for", async () => {
    const { org, pageId, token } = await teamToken();
    const other = await page(org.teamAdmin, org.teamA);
    expect((await pull(token.token, other)).status).toBe(401);
    expect((await push(token.token, other, org.teamA)).status).toBe(401);
    // A page that does not exist yet cannot be made with a token.
    expect((await push(token.token, newPageId(), org.teamA)).status).toBe(401);
    const made = await callJson<{ artifact: { id: string } }>(`/v1/pages/${pageId}/artifact`, {
      method: "POST",
      token: org.teamAdmin.token,
      device: org.teamAdmin.device,
    });
    const artifactId = made.body.artifact.id;
    const refused: [string, string, unknown][] = [
      [`/v1/pages/${pageId}/artifact`, "POST", undefined],
      [`/v1/pages/${pageId}/tokens`, "POST", { harness: "claude" }],
      [`/v1/pages/${pageId}/tokens/${token.jti}`, "DELETE", undefined],
      [`/v1/artifacts/${artifactId}`, "GET", undefined],
      [`/v1/artifacts/${artifactId}/share`, "POST", { public_link_role: "viewer" }],
      [`/v1/artifacts/${artifactId}`, "DELETE", undefined],
      [`/v1/artifacts`, "GET", undefined],
      [`/v1/me`, "GET", undefined],
      [`/v1/owners/${org.teamA}/pages/changes`, "GET", undefined],
    ];
    for (const [path, method, body] of refused) {
      expect((await withToken(token.token, path, method, body)).status, `${method} ${path}`).toBe(401);
    }
  });

  it("is refused when tampered with, expired or signed by another key", async () => {
    const { org, pageId, token } = await teamToken();
    const [prefix, payload, signature] = token.token.split(".");
    const claims = JSON.parse(atob((payload ?? "").replace(/-/g, "+").replace(/_/g, "/")));
    const forge = (patch: Record<string, unknown>) =>
      `${prefix}.${btoa(JSON.stringify({ ...claims, ...patch })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}.${signature}`;
    expect((await pull(forge({ page_id: newPageId() }), pageId)).status).toBe(401);
    expect((await pull(forge({ scopes: ["page:read", "page:write", "asset:upload", "artifact:share"] }), pageId)).status).toBe(401);
    expect((await pull(`${token.token}x`, pageId)).status).toBe(401);
    const { kid: _kid, ...rest } = claims;
    const expired = await signPageToken(env, { ...rest, iat: claims.iat - 7200, exp: claims.iat - 3600 });
    expect((await pull(expired, pageId)).status).toBe(401);
    const otherKey = await signPageToken({ PAGE_TOKEN_KEY: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))) }, rest);
    expect((await pull(otherKey, pageId)).status).toBe(401);
    expect((await push(token.token, pageId, org.teamA)).status).toBe(200);
  });
});

describe("a token stops at once", () => {
  it("when its minter revokes it, audited", async () => {
    const { org, pageId, token } = await teamToken();
    expect((await pull(token.token, pageId)).status).toBe(200);
    const revoked = await call(`/v1/pages/${pageId}/tokens/${token.jti}`, { method: "DELETE", token: org.member.token, device: org.member.device });
    expect(revoked.status).toBe(200);
    expect((await pull(token.token, pageId)).status).toBe(401);
    expect(await audits(pageId)).toEqual(["artifact.token_mint", "artifact.token_revoke"]);
  });

  it("when the page's owner revokes it; another editor may not", async () => {
    const { org, pageId, token } = await teamToken();
    const editor = await fixture.person("tok-editor");
    await join(org, editor, org.teamA);
    expect((await call(`/v1/pages/${pageId}/tokens/${token.jti}`, { method: "DELETE", token: editor.token, device: editor.device })).status).toBe(404);
    expect((await pull(token.token, pageId)).status).toBe(200);
    expect((await call(`/v1/pages/${pageId}/tokens/${token.jti}`, { method: "DELETE", token: org.teamAdmin.token, device: org.teamAdmin.device })).status).toBe(200);
    expect((await pull(token.token, pageId)).status).toBe(401);
  });

  it("when the minter leaves the team", async () => {
    const { org, pageId, token } = await teamToken();
    const removed = await call(`/v1/owners/${org.teamA}/members/${org.member.sub}`, { method: "DELETE", token: org.owner.token, device: org.owner.device });
    expect(removed.status).toBe(200);
    expect((await pull(token.token, pageId)).status).toBe(401);
  });

  it("when the organization turns agents off or changes policy", async () => {
    const { org, pageId, token } = await teamToken();
    await callJson(`/v1/organizations/${org.id}/policy`, { method: "PATCH", token: org.owner.token, device: org.owner.device, body: { artifact_agent_publish: "always_ask" } });
    expect((await pull(token.token, pageId)).status).toBe(401);
    const second = await minted(org.member, pageId);
    expect((await pull(second.token, pageId)).status).toBe(200);
    await callJson(`/v1/organizations/${org.id}/policy`, { method: "PATCH", token: org.owner.token, device: org.owner.device, body: { artifact_agent_publish: "off" } });
    expect((await pull(second.token, pageId)).status).toBe(401);
  });

  it("when sharing changes or the page is taken down", async () => {
    const { org, pageId } = await teamToken();
    const made = await callJson<{ artifact: { id: string } }>(`/v1/pages/${pageId}/artifact`, {
      method: "POST",
      token: org.teamAdmin.token,
      device: org.teamAdmin.device,
    });
    const artifactId = made.body.artifact.id;
    const token = await minted(org.member, pageId);
    expect((await pull(token.token, pageId)).status).toBe(200);
    await env.DB.prepare("UPDATE artifacts SET grant_epoch = grant_epoch + 1 WHERE id = ?").bind(artifactId).run();
    expect((await pull(token.token, pageId)).status).toBe(401);
    const next = await minted(org.member, pageId);
    await env.DB.prepare("UPDATE artifacts SET takedown_at = '2026-12-11T00:00:00.000Z', takedown_reason = 'test' WHERE id = ?").bind(artifactId).run();
    expect((await pull(next.token, pageId)).status).toBe(401);
    expect((await mint(org.member, pageId)).body.error).toBe("takedown_active");
  });

  it("when a personal page becomes governed by an organization", async () => {
    const org = await fixture.organization();
    const owner = await fixture.person("tok-joins-org");
    const pageId = await page(owner, owner.ownerId);
    const token = await minted(owner, pageId);
    expect((await pull(token.token, pageId)).status).toBe(200);
    await env.DB.prepare("UPDATE owners SET org_id = ?1 WHERE id = ?2").bind(org.id, owner.ownerId).run();
    expect((await pull(token.token, pageId)).status).toBe(401);
  });

  it("when an org admin revokes a token on a managed member's personal page", async () => {
    const org = await fixture.organization();
    await env.DB.prepare("UPDATE owners SET org_id = ?1 WHERE id = ?2").bind(org.id, org.member.ownerId).run();
    const pageId = await page(org.member, org.member.ownerId);
    const token = await minted(org.member, pageId);
    expect((await pull(token.token, pageId)).status).toBe(200);
    // A stranger or plain team admin outside the personal owner cannot revoke it.
    expect((await call(`/v1/pages/${pageId}/tokens/${token.jti}`, { method: "DELETE", token: org.teamAdmin.token, device: org.teamAdmin.device })).status).toBe(404);
    const revoked = await call(`/v1/pages/${pageId}/tokens/${token.jti}`, { method: "DELETE", token: org.owner.token, device: org.owner.device });
    expect(revoked.status).toBe(200);
    expect((await pull(token.token, pageId)).status).toBe(401);
    expect(await audits(pageId)).toEqual(["artifact.token_mint", "artifact.token_revoke"]);
  });

  it("refuses unapproved agent-marked mint calls", async () => {
    const owner = await fixture.person("tok-agent-mint");
    const pageId = await page(owner, owner.ownerId);
    const unapproved = await callJson<Minted>(`/v1/pages/${pageId}/tokens`, {
      method: "POST",
      token: owner.token,
      device: owner.device,
      headers: { "x-bridge-agent": "claude" },
      body: { harness: "claude" },
    });
    expect(unapproved.status).toBe(403);
    expect(unapproved.body.error).toBe("policy_agent_publish_needs_approval");
  });
});
