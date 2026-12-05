/**
 * Factory evidence: uploads checked against their digest, retention from the
 * organization's policy, short-lived signed links, 404 for anyone outside the
 * owner, 410 once a link or object expires, and the daily purge.
 */
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { addMembership } from "../src/directory";
import { MAX_LINK_SECONDS, purgeExpiredEvidence } from "../src/evidence-vault";
import worker from "../src/index";
import README from "../README.md?raw";
import { call, callJson, FakeWorkOS, makeKey, signIn, type SignedIn, type SigningKey } from "./helpers";
import { WorkosDirectoryFake } from "./workos-fake";

let key: SigningKey;
let unique = 0;
const next = (prefix: string) => `${prefix}_${(unique += 1).toString().padStart(4, "0")}`;

interface Person extends SignedIn {
  sub: string;
}

async function person(prefix = "user"): Promise<Person> {
  const sub = next(prefix);
  return { ...(await signIn(key, sub, `${next("device")}_mac`)), sub };
}

async function organization(): Promise<{ id: string; ownerId: string; owner: Person; member: Person }> {
  const owner = await person("owner");
  const created = await callJson<{ organization: { id: string }; owner: { id: string } }>("/v1/organizations", {
    method: "POST",
    token: owner.token,
    device: owner.device,
    body: { name: "Acme" },
  });
  expect(created.status).toBe(201);
  const member = await person("member");
  await addMembership(
    env.DB,
    { ownerId: created.body.owner.id, personId: member.sub, role: "member", source: "manual" },
    { personId: owner.sub, deviceId: owner.device },
    new Date().toISOString(),
  );
  return { id: created.body.organization.id, ownerId: created.body.owner.id, owner, member };
}

async function sha256(bytes: Uint8Array): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function bucket(): R2Bucket {
  if (!env.EVIDENCE) throw new Error("no EVIDENCE binding");
  return env.EVIDENCE;
}

const LOG = new TextEncoder().encode("$ sh tests/sum_test.sh\nexit: 0\n");

function upload(who: Person, ownerId: string, digest: string, body: Uint8Array, headers: Record<string, string> = {}) {
  return exports.default.fetch(
    new Request(`https://cloud.test/v1/owners/${ownerId}/evidence/${digest}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${who.token}`,
        "x-bridge-device": who.device,
        "content-type": "text/plain",
        "x-bridge-evidence-kind": "log",
        ...headers,
      },
      body,
    }),
  );
}

function link(who: Person, ownerId: string, digest: string) {
  return callJson<{ url: string; expires_at: string; error?: string }>(`/v1/owners/${ownerId}/evidence/${digest}/link`, {
    method: "POST",
    token: who.token,
    device: who.device,
  });
}

/** Fetch a link's path the way a browser would: no token, no device. */
function open(url: string) {
  const parsed = new URL(url);
  return call(`${parsed.pathname}${parsed.search}`);
}

async function sign(ownerId: string, digest: string, exp: number): Promise<string> {
  const hmac = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(env.EVIDENCE_LINK_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", hmac, new TextEncoder().encode(`${ownerId}\n${digest}\n${exp}`));
  return btoa(String.fromCharCode(...new Uint8Array(mac))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

beforeAll(async () => {
  key = await makeKey("kid-evidence");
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

describe("evidence upload", () => {
  it("stores the bytes under the owner's retention prefix when the digest matches", async () => {
    const me = await person();
    const digest = await sha256(LOG);
    const response = await upload(me, me.ownerId, digest, LOG);
    expect(response.status).toBe(201);
    const body = (await response.json()) as { sha256: string; size: number; retention_days: number; expires_at: string };
    expect(body).toMatchObject({ sha256: digest, size: LOG.byteLength, retention_days: 30 });
    const object = await bucket().get(`ttl-30/${me.ownerId}/${digest}`);
    if (!object) throw new Error("not stored");
    expect(new Uint8Array(await object.arrayBuffer())).toEqual(LOG);
    expect(object.customMetadata).toMatchObject({ kind: "log", orgId: "", expiresAt: body.expires_at });
    expect(object.httpMetadata?.contentType).toBe("text/plain");
  });

  it("refuses a digest mismatch, an unknown type or kind, and a body over 25 MiB", async () => {
    const me = await person();
    const digest = await sha256(LOG);
    const wrong = await upload(me, me.ownerId, "0".repeat(64), LOG);
    expect(wrong.status).toBe(400);
    expect(await wrong.json()).toMatchObject({ error: "digest_mismatch" });
    expect((await upload(me, me.ownerId, digest, LOG, { "content-type": "text/html" })).status).toBe(400);
    expect((await upload(me, me.ownerId, digest, LOG, { "x-bridge-evidence-kind": "secrets" })).status).toBe(400);
    expect((await upload(me, me.ownerId, "not-a-digest", LOG)).status).toBe(404);
    const big = await upload(me, me.ownerId, digest, LOG, { "content-length": String(25 * 1024 * 1024 + 1) });
    expect(big.status).toBe(413);
  });

  it("takes the retention from the organization's policy", async () => {
    const org = await organization();
    const patch = (days: unknown) =>
      callJson<{ policy: { evidence_retention_days: number } }>(`/v1/organizations/${org.id}/policy`, {
        method: "PATCH",
        token: org.owner.token,
        device: org.owner.device,
        body: { evidence_retention_days: days },
      });
    expect((await patch(45)).status).toBe(400);
    const set = await patch(90);
    expect(set.status).toBe(200);
    expect(set.body.policy.evidence_retention_days).toBe(90);

    const digest = await sha256(LOG);
    expect((await upload(org.owner, org.ownerId, digest, LOG)).status).toBe(201);
    const object = await bucket().head(`ttl-90/${org.ownerId}/${digest}`);
    expect(object?.customMetadata?.orgId).toBe(org.id);

    await patch(365);
    expect((await upload(org.owner, org.ownerId, digest, LOG)).status).toBe(201);
    expect(await bucket().head(`ttl-90/${org.ownerId}/${digest}`)).toBeNull();
    expect(await bucket().head(`ttl-365/${org.ownerId}/${digest}`)).not.toBeNull();
  });

  it("answers 404 to anyone outside the owner, for upload and link alike", async () => {
    const org = await organization();
    const outsider = await person("outsider");
    const digest = await sha256(LOG);
    expect((await upload(org.owner, org.ownerId, digest, LOG)).status).toBe(201);
    expect((await upload(outsider, org.ownerId, digest, LOG)).status).toBe(404);
    expect((await link(outsider, org.ownerId, digest)).status).toBe(404);
    expect((await link(org.member, org.ownerId, digest)).status).toBe(200);
    expect((await link(org.owner, org.ownerId, "f".repeat(64))).status).toBe(404);
  });
});

describe("evidence links", () => {
  it("open the bytes for at most 15 minutes without a token, and no-store", async () => {
    const me = await person();
    const digest = await sha256(LOG);
    await upload(me, me.ownerId, digest, LOG);
    const made = await link(me, me.ownerId, digest);
    expect(made.status).toBe(200);
    expect(made.body.url.startsWith(`https://cloud.test/v1/evidence/${me.ownerId}/${digest}?exp=`)).toBe(true);
    expect(Date.parse(made.body.expires_at) - Date.now()).toBeLessThanOrEqual(MAX_LINK_SECONDS * 1000);

    const opened = await open(made.body.url);
    expect(opened.status).toBe(200);
    expect(new Uint8Array(await opened.arrayBuffer())).toEqual(LOG);
    expect(opened.headers.get("cache-control")).toBe("private, no-store");
    expect(opened.headers.get("content-type")).toBe("text/plain");
    expect(opened.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("refuse a tampered, moved or missing signature with 403 and an expired link with 410", async () => {
    const me = await person();
    const digest = await sha256(LOG);
    await upload(me, me.ownerId, digest, LOG);
    const url = new URL((await link(me, me.ownerId, digest)).body.url);
    const exp = Number(url.searchParams.get("exp"));
    const sig = url.searchParams.get("sig") ?? "";

    const flipped = `${sig.slice(0, -2)}${sig.endsWith("AA") ? "BB" : "AA"}`;
    expect((await call(`/v1/evidence/${me.ownerId}/${digest}?exp=${exp}&sig=${flipped}`)).status).toBe(403);
    expect((await call(`/v1/evidence/${me.ownerId}/${digest}?exp=${exp + 600}&sig=${sig}`)).status).toBe(403);
    expect((await call(`/v1/evidence/${me.ownerId}/${"e".repeat(64)}?exp=${exp}&sig=${sig}`)).status).toBe(403);
    expect((await call(`/v1/evidence/${me.ownerId}/${digest}?exp=${exp}`)).status).toBe(403);
    expect((await call(`/v1/evidence/${me.ownerId}/${digest}?exp=soon&sig=${sig}`)).status).toBe(403);

    const past = Math.floor(Date.now() / 1000) - 5;
    const expired = await call(`/v1/evidence/${me.ownerId}/${digest}?exp=${past}&sig=${await sign(me.ownerId, digest, past)}`);
    expect(expired.status).toBe(410);
    expect(await expired.json()).toMatchObject({ error: "link_expired" });
  });

  it("answer 410 once the object itself has expired, even before the purge", async () => {
    const me = await person();
    const digest = await sha256(LOG);
    await bucket().put(`ttl-30/${me.ownerId}/${digest}`, LOG, {
      httpMetadata: { contentType: "text/plain" },
      customMetadata: { expiresAt: new Date(Date.now() - 1000).toISOString(), orgId: "", kind: "log" },
    });
    const made = await link(me, me.ownerId, digest);
    expect(made.status).toBe(410);
    expect(made.body.error).toBe("evidence_expired");
    const exp = Math.floor(Date.now() / 1000) + 60;
    const opened = await call(`/v1/evidence/${me.ownerId}/${digest}?exp=${exp}&sig=${await sign(me.ownerId, digest, exp)}`);
    expect(opened.status).toBe(410);
    expect(await opened.json()).toMatchObject({ error: "evidence_expired" });
  });
});

describe("evidence purge", () => {
  it("the daily cron deletes objects past their expiry and keeps the rest", async () => {
    const owner = `own_${"a".repeat(32)}`;
    const old = `ttl-90/${owner}/${"1".repeat(64)}`;
    const fresh = `ttl-30/${owner}/${"2".repeat(64)}`;
    const now = Date.now();
    await bucket().put(old, LOG, { customMetadata: { expiresAt: new Date(now - 1).toISOString() } });
    await bucket().put(fresh, LOG, { customMetadata: { expiresAt: new Date(now + 86_400_000).toISOString() } });
    expect(await purgeExpiredEvidence(env, now)).toBeGreaterThanOrEqual(1);
    expect(await bucket().head(old)).toBeNull();
    expect(await bucket().head(fresh)).not.toBeNull();

    await bucket().put(old, LOG, { customMetadata: { expiresAt: new Date(now - 1).toISOString() } });
    const controller = { scheduledTime: now, cron: "17 3 * * *", noRetry() {} } as ScheduledController;
    await worker.scheduled(controller, env);
    expect(await bucket().head(old)).toBeNull();
  });

  it("is documented with a lifecycle rule per retention prefix", () => {
    for (const days of [30, 90, 365]) expect(README).toContain(`ttl-${days}/`);
    expect(README).toContain("evidence_retention_days");
  });
});
