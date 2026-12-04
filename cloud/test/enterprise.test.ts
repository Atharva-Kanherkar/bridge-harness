/**
 * Slice O2: enterprise sign-in. WorkOS webhooks (signature, replay, order),
 * directory groups and users, SSO-managed people, offboarding, domains, the
 * Admin Portal link, and refusals of hand edits to what the directory owns.
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { markerId } from "../src/webhooks";
import {
  callJson,
  count,
  directoryRowCount,
  FakeWorkOS,
  makeKey,
  signIn,
  type SignedIn,
  type SigningKey,
} from "./helpers";
import { deliver, eventId, signedRequest, WorkosDirectoryFake } from "./workos-fake";

let key: SigningKey;
let fake: WorkosDirectoryFake;
let unique = 0;
const next = (prefix: string) => `${prefix}_${(unique += 1).toString().padStart(4, "0")}`;

interface Person extends SignedIn {
  sub: string;
}

async function person(prefix = "user"): Promise<Person> {
  const sub = next(prefix);
  const signed = await signIn(key, sub, `${next("device")}_mac`);
  return { ...signed, sub };
}

interface Org {
  id: string;
  ownerId: string;
  workosId: string;
  admin: Person;
}

async function organization(): Promise<Org> {
  const admin = await person("admin");
  const created = await callJson<{
    organization: { id: string; workos_organization_id: string };
    owner: { id: string };
  }>("/v1/organizations", {
    method: "POST",
    token: admin.token,
    device: admin.device,
    body: { name: "Acme" },
  });
  expect(created.status).toBe(201);
  return {
    id: created.body.organization.id,
    ownerId: created.body.owner.id,
    workosId: created.body.organization.workos_organization_id,
    admin,
  };
}

beforeAll(async () => {
  key = await makeKey("kid-enterprise");
});

beforeEach(() => {
  const workos = new FakeWorkOS();
  workos.publish("client_test_primary", key);
  workos.install();
  fake = new WorkosDirectoryFake();
  fake.install(workos);
});

afterEach(() => {
  vi.restoreAllMocks();
});

const domainData = (org: Org, domain: string, state: string) => ({
  object: "organization_domain",
  id: next("org_domain"),
  organization_id: org.workosId,
  domain,
  state,
});

async function domains(orgId: string) {
  const { results } = await env.DB.prepare(
    "SELECT domain, verified_at FROM organization_domains WHERE org_id = ?1 ORDER BY domain",
  )
    .bind(orgId)
    .all<{ domain: string; verified_at: string | null }>();
  return results;
}

describe("webhook endpoint", () => {
  it("refuses every delivery when no webhook secret is set", async () => {
    const request = await signedRequest(JSON.stringify({ id: eventId(), event: "dsync.activated", data: {} }));
    const response = await worker.fetch(request, { ...env, WORKOS_WEBHOOK_SECRET: undefined });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "webhooks_unavailable" });
  });

  it("changes nothing for a bad signature", async () => {
    const org = await organization();
    const before = await directoryRowCount();
    const data = domainData(org, "acme.test", "verified");
    for (const options of [
      { secret: "whsec_wrong" },
      { signedBody: JSON.stringify({ tampered: true }) },
      { header: null },
      { header: "garbage" },
      { header: "t=abc, v1=00" },
      { header: `t=${Date.now()}` },
    ]) {
      const answer = await deliver("organization_domain.verified", data, options);
      expect(answer, JSON.stringify(options)).toEqual({ status: 401, body: { error: "bad_signature" } });
    }
    expect(await directoryRowCount()).toBe(before);
    expect(await domains(org.id)).toEqual([]);
  });

  it("changes nothing for a signature older or newer than five minutes", async () => {
    const org = await organization();
    const before = await directoryRowCount();
    const data = domainData(org, "acme.test", "verified");
    for (const at of [Date.now() - 6 * 60 * 1000, Date.now() + 6 * 60 * 1000]) {
      const answer = await deliver("organization_domain.verified", data, { at });
      expect(answer).toEqual({ status: 401, body: { error: "stale_signature" } });
    }
    expect(await directoryRowCount()).toBe(before);
  });

  it("refuses a body that is not an event, and one over 1 MiB", async () => {
    for (const body of ["[]", "not json", JSON.stringify({ id: "nope", event: "x.y", data: {} })]) {
      const response = await worker.fetch(await signedRequest(body), env);
      expect(response.status, body).toBe(400);
    }
    const huge = JSON.stringify({ id: eventId(), event: "dsync.activated", data: { pad: "x".repeat(1024 * 1024) } });
    expect((await worker.fetch(await signedRequest(huge), env)).status).toBe(413);
  });

  it("ignores events it does not act on and organizations it does not know", async () => {
    const before = await directoryRowCount();
    expect(await deliver("user.updated", { id: "user_x" })).toEqual({
      status: 200,
      body: { received: true, ignored: true },
    });
    expect(
      await deliver("organization_domain.verified", {
        organization_id: "org_unknown",
        domain: "nobody.test",
        state: "verified",
      }),
    ).toEqual({ status: 200, body: { received: true, ignored: true } });
    expect(await directoryRowCount()).toBe(before);
  });

  it("handles a repeated event id once", async () => {
    const org = await organization();
    const id = eventId();
    const first = await deliver("organization_domain.verified", domainData(org, "acme.test", "verified"), { id });
    expect(first).toEqual({ status: 200, body: { received: true } });
    const after = await directoryRowCount();
    expect(await count("audit_events", "id = ?1", markerId(id))).toBe(1);

    // The same delivery again, and the same id carrying different data.
    const again = await deliver("organization_domain.verified", domainData(org, "acme.test", "verified"), { id });
    const altered = await deliver("organization_domain.deleted", domainData(org, "acme.test", "verified"), { id });
    for (const answer of [again, altered]) {
      expect(answer).toEqual({ status: 200, body: { received: true, duplicate: true } });
    }
    expect(await directoryRowCount()).toBe(after);
    expect((await domains(org.id)).map((row) => row.domain)).toEqual(["acme.test"]);
  });
});

describe("organization domains", () => {
  it("fills domains from WorkOS and never takes one verified elsewhere", async () => {
    const acme = await organization();
    const other = await organization();
    const name = `${next("acme").replace("_", "-")}.test`;

    await deliver("organization_domain.created", domainData(acme, name.toUpperCase(), "pending"));
    expect(await domains(acme.id)).toEqual([{ domain: name, verified_at: null }]);

    await deliver("organization_domain.verified", domainData(acme, name, "verified"));
    expect((await domains(acme.id))[0]?.verified_at).not.toBeNull();

    // Another organization claims the same domain: listed, never verified.
    await deliver("organization_domain.verified", domainData(other, name, "verified"));
    expect(await domains(other.id)).toEqual([]);
    await deliver("organization_domain.created", domainData(other, name, "pending"));
    expect(await domains(other.id)).toEqual([{ domain: name, verified_at: null }]);

    await deliver("organization_domain.verification_failed", {
      reason: "domain_verification_period_expired",
      organization_domain: domainData(acme, name, "failed"),
    });
    expect(await domains(acme.id)).toEqual([{ domain: name, verified_at: null }]);

    await deliver("organization_domain.deleted", domainData(acme, name, "verified"));
    expect(await domains(acme.id)).toEqual([]);
  });
});
