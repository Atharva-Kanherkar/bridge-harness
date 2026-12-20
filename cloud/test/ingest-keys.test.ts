// Ingest keys (Team Dashboard 18): create, list and revoke, who may, the
// limit, the audit rows, and that only the secret's hash is kept.

import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { authenticateIngestKey, MAX_LIVE_KEYS } from "../src/ingest-keys";
import { call, callJson, FakeWorkOS, makeKey, type SigningKey } from "./helpers";
import { orgFixture, type Org, type Person } from "./org-fixture";
import { WorkosDirectoryFake } from "./workos-fake";

let key: SigningKey;
const { organization, person } = orgFixture(() => key);

beforeAll(async () => {
  key = await makeKey("kid-ingest-keys");
});

beforeEach(() => {
  const workos = new FakeWorkOS();
  workos.publish("client_test_primary", key);
  workos.install();
  new WorkosDirectoryFake().install(workos);
});

afterEach(() => {
  vi.restoreAllMocks();
});

interface KeyView {
  id: string;
  label: string;
  identity: string | null;
  repo: string | null;
  claude_billing: string;
  created_by: string;
  created_by_name: string | null;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  accepted_events: number;
  unmatched_events: number;
}

const keysPath = (org: Org) => `/v1/organizations/${org.id}/ingest-keys`;

const create = (who: Person, org: Org, body: unknown) =>
  callJson<{ key?: KeyView; token?: string; error?: string; detail?: string }>(keysPath(org), { method: "POST", token: who.token, device: who.device, body });

const list = (who: Person, org: Org) => callJson<{ keys?: KeyView[]; error?: string }>(keysPath(org), { token: who.token, device: who.device });

const revoke = (who: Person, org: Org, keyId: string) =>
  callJson<{ key?: KeyView; error?: string }>(`${keysPath(org)}/${keyId}`, { method: "DELETE", token: who.token, device: who.device });

async function auditRows(orgId: string) {
  const { results } = await env.DB.prepare("SELECT action, actor_person_id, detail FROM audit_events WHERE org_id = ?1 AND action LIKE 'ingest_key.%' ORDER BY at, id")
    .bind(orgId)
    .all<{ action: string; actor_person_id: string; detail: string }>();
  return results.map((row) => ({ ...row, detail: JSON.parse(row.detail) as Record<string, unknown> }));
}

describe("ingest keys", () => {
  it("are for org owners and admins: everyone else gets 404", async () => {
    const org = await organization();
    const outsider = await person("outsider");
    for (const who of [org.teamAdmin, org.member, outsider]) {
      expect((await list(who, org)).status).toBe(404);
      expect((await create(who, org, { label: "CI" })).status).toBe(404);
    }
    expect((await list(org.owner, org)).status).toBe(200);
    expect((await create(org.admin, org, { label: "CI" })).status).toBe(201);
  });

  it("show the token once and keep only its secret's hash", async () => {
    const org = await organization();
    const made = await create(org.owner, org, { label: "Web CI", identity: "ci:acme/web", repo: "Acme/Web" });
    expect(made.status).toBe(201);
    const token = made.body.token ?? "";
    expect(token).toMatch(/^bik1\.ik_[0-9a-f]{24}\.[A-Za-z0-9_-]{43}$/);
    expect(made.body.key).toMatchObject({
      label: "Web CI",
      identity: "ci:acme/web",
      repo: "acme/web",
      claude_billing: "unknown",
      created_by: org.owner.sub,
      revoked_at: null,
      accepted_events: 0,
      unmatched_events: 0,
    });
    const plan = await create(org.owner, org, { label: "Laptops", claude_billing: "subscription" });
    expect([plan.status, plan.body.key?.claude_billing]).toEqual([201, "subscription"]);
    expect((await authenticateIngestKey(env.DB, `Bearer ${plan.body.token}`))?.claudeBilling).toBe("subscription");

    const secret = token.split(".")[2] ?? "";
    const stored = await env.DB.prepare("SELECT * FROM ingest_keys WHERE id = ?1").bind(made.body.key?.id).first<Record<string, unknown>>();
    expect(JSON.stringify(stored)).not.toContain(secret);
    expect(stored?.secret_hash).toMatch(/^[0-9a-f]{64}$/);

    const listed = await list(org.owner, org);
    expect(JSON.stringify(listed.body)).not.toContain(secret);
    expect(JSON.stringify(listed.body)).not.toContain(String(stored?.secret_hash));
    expect(listed.body.keys?.map((row) => row.id)).toEqual([plan.body.key?.id, made.body.key?.id]);
    expect(Object.keys(listed.body.keys?.[0] ?? {}).toSorted()).toEqual([
      "accepted_events",
      "claude_billing",
      "created_at",
      "created_by",
      "created_by_name",
      "id",
      "identity",
      "label",
      "last_used_at",
      "repo",
      "revoked_at",
      "unmatched_events",
    ]);
  });

  it("check what they are given", async () => {
    const org = await organization();
    const bad = [
      {},
      { label: "" },
      { label: "x".repeat(65) },
      { label: "line\nbreak" },
      { label: "CI", identity: "has space" },
      { label: "CI", identity: "x".repeat(65) },
      { label: "CI", repo: "no-slash" },
      { label: "CI", repo: "../etc" },
      { label: "CI", secret_hash: "0" },
      { label: "CI", claude_billing: "plan" },
      { label: "CI", claude_billing: null },
    ];
    for (const body of bad) expect((await create(org.owner, org, body)).status, JSON.stringify(body)).toBe(400);
  });

  it("authenticate by their token until revoked, and a revoke is audited once", async () => {
    const org = await organization();
    const made = await create(org.owner, org, { label: "Box" });
    const token = made.body.token ?? "";
    const keyId = made.body.key?.id ?? "";
    expect((await authenticateIngestKey(env.DB, `Bearer ${token}`))?.orgId).toBe(org.id);
    const wrongSecret = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
    for (const header of [null, "", "Bearer ", `Bearer ${wrongSecret}`, `Basic ${token}`, `Bearer bik1.ik_${"0".repeat(24)}.${"A".repeat(43)}`]) {
      expect(await authenticateIngestKey(env.DB, header), String(header)).toBeNull();
    }

    const revoked = await revoke(org.admin, org, keyId);
    expect(revoked.status).toBe(200);
    expect(revoked.body.key?.revoked_at).not.toBeNull();
    expect(await authenticateIngestKey(env.DB, `Bearer ${token}`)).toBeNull();
    expect(await revoke(org.owner, org, keyId)).toEqual({ status: 409, body: { error: "key_revoked" } });

    expect(await auditRows(org.id)).toEqual([
      { action: "ingest_key.create", actor_person_id: org.owner.sub, detail: { key_id: keyId, label: "Box", identity: null, repo: null, claude_billing: "unknown" } },
      { action: "ingest_key.revoke", actor_person_id: org.admin.sub, detail: { key_id: keyId, label: "Box", identity: null } },
    ]);
    expect(JSON.stringify(await auditRows(org.id))).not.toContain(token.split(".")[2] ?? "-");
  });

  it("revoke with their audit row or not at all, so a retry after a failure is recorded", async () => {
    const org = await organization();
    const made = await create(org.owner, org, { label: "Box", identity: "ci:box" });
    const keyId = made.body.key?.id ?? "";
    // D1 refuses the audit insert after the revoke's update would have run.
    const failing = new Proxy(env.DB, {
      get(held, prop) {
        const value = Reflect.get(held, prop) as unknown;
        if (prop === "prepare") return (query: string) => held.prepare(query.replace("INSERT INTO audit_events", "INSERT INTO no_such_table"));
        return typeof value === "function" ? value.bind(held) : value;
      },
    });
    const request = new Request<unknown, IncomingRequestCfProperties>(`https://cloud.test${keysPath(org)}/${keyId}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${org.admin.token}`, "x-bridge-device": org.admin.device },
    });
    expect((await worker.fetch(request, { ...env, DB: failing })).status).toBe(500);
    const live = await env.DB.prepare("SELECT revoked_at FROM ingest_keys WHERE id = ?1").bind(keyId).first();
    expect(live).toEqual({ revoked_at: null });
    expect((await revoke(org.admin, org, keyId)).status).toBe(200);
    expect((await auditRows(org.id)).filter((row) => row.action === "ingest_key.revoke")).toEqual([
      { action: "ingest_key.revoke", actor_person_id: org.admin.sub, detail: { key_id: keyId, label: "Box", identity: "ci:box" } },
    ]);
  });

  it("stop working when their organization is deleted", async () => {
    const org = await organization();
    const token = (await create(org.owner, org, { label: "Box" })).body.token ?? "";
    await env.DB.prepare("UPDATE organizations SET deleted_at = ?2 WHERE id = ?1").bind(org.id, new Date().toISOString()).run();
    expect(await authenticateIngestKey(env.DB, `Bearer ${token}`)).toBeNull();
  });

  it("cannot be revoked from another organization", async () => {
    const org = await organization();
    const other = await organization();
    const keyId = (await create(org.owner, org, { label: "Box" })).body.key?.id ?? "";
    expect((await revoke(other.owner, other, keyId)).status).toBe(404);
    expect((await revoke(org.owner, org, "ik_nope")).status).toBe(404);
    expect((await call(`${keysPath(org)}/${keyId}`, { method: "DELETE", token: org.member.token, device: org.member.device })).status).toBe(404);
  });

  it("stop at 50 live keys, and a revoke frees a place", async () => {
    const org = await organization();
    const ids: string[] = [];
    for (let index = 0; index < MAX_LIVE_KEYS; index += 1) {
      const made = await create(org.owner, org, { label: `k${index}` });
      expect(made.status).toBe(201);
      ids.push(made.body.key?.id ?? "");
    }
    expect(await create(org.owner, org, { label: "one more" })).toEqual({ status: 409, body: { error: "too_many_keys" } });
    expect((await auditRows(org.id)).length).toBe(MAX_LIVE_KEYS);
    await revoke(org.owner, org, ids[0] ?? "");
    expect((await create(org.owner, org, { label: "one more" })).status).toBe(201);
    const listed = await list(org.owner, org);
    expect(listed.body.keys).toHaveLength(MAX_LIVE_KEYS + 1);
  });
});
