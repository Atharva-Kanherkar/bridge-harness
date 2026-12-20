/**
 * A12 part 3: operator triage of reports on personal artifacts. Inert until
 * ABUSE_REVIEWER_SECRET is set; a takedown locks the page and its owner out
 * of republishing.
 */
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../src/bytes";
import { call, callJson, count, FakeWorkOS, makeKey, recordPurges, type SignedIn, type SigningKey } from "./helpers";
import { now, orgFixture } from "./org-fixture";
import { newPageId, Page, pushPage, wireUpdate } from "./pages-fixture";
import { WorkosDirectoryFake } from "./workos-fake";

const SECRET = "ops-secret-0123456789abcdef0123456789abcdef";
let key: SigningKey;
const fixture = orgFixture(() => key);

beforeAll(async () => {
  key = await makeKey("ops-key");
});

beforeEach(() => {
  const workos = new FakeWorkOS();
  workos.publish("client_test_primary", key);
  workos.install();
  new WorkosDirectoryFake().install(workos);
  (env as { ABUSE_REVIEWER_SECRET?: string }).ABUSE_REVIEWER_SECRET = SECRET;
});

afterEach(() => {
  vi.restoreAllMocks();
  (env as { ABUSE_REVIEWER_SECRET?: string }).ABUSE_REVIEWER_SECRET = undefined;
});

const ops = (path: string, init: { method?: string; body?: unknown; secret?: string | null } = {}) => {
  const headers: Record<string, string> = { "content-type": "application/json" };
  const secret = init.secret === undefined ? SECRET : init.secret;
  if (secret !== null) headers.authorization = `Bearer ${secret}`;
  return exports.default.fetch(
    new Request(`https://cloud.test${path}`, { method: init.method ?? "GET", headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) }),
  );
};

async function sharedPage(who: SignedIn, ownerId = who.ownerId, pageId = newPageId()): Promise<string> {
  expect((await pushPage(who, pageId, ownerId, [await wireUpdate(new Page().type("# Plan"))])).status).toBe(200);
  const made = await callJson<{ artifact: { id: string } }>(`/v1/pages/${pageId}/artifact`, { method: "POST", token: who.token, device: who.device });
  expect(made.status).toBe(201);
  return made.body.artifact.id;
}

async function fileReport(artifactId: string, orgId: string | null = null, reason = "phishing"): Promise<string> {
  const id = `arep_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
  await env.DB.prepare(
    "INSERT INTO artifact_reports (id, artifact_id, org_id, reason, detail, reporter_ip_hash, status, created_at) VALUES (?1, ?2, ?3, ?4, '', ?5, 'open', ?6)",
  )
    .bind(id, artifactId, orgId, reason, "f".repeat(64), now())
    .run();
  return id;
}

const takedown = (id: string) => ops(`/v1/ops/artifact-reports/${id}/resolve`, { method: "POST", body: { action: "takedown", reason: "Phishing" } });

/** Run `racer` just before the next batch on the primary, as a request landing between the checks and the write would. */
function raceBeforeBatch(racer: () => Promise<unknown>) {
  const real = env.DB.withSession.bind(env.DB);
  let fired = false;
  return vi.spyOn(env.DB, "withSession").mockImplementation((constraint) => {
    const session = real(constraint);
    return new Proxy(session, {
      get(target, prop) {
        if (prop === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            if (!fired) {
              fired = true;
              await racer();
            }
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, prop) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
  });
}

async function publish(who: SignedIn, artifactId: string) {
  const bytes = new TextEncoder().encode(JSON.stringify({ databases: [], features: [], images: [], markdown: crypto.randomUUID(), schema: 1, title: "Plan" }));
  const response = await exports.default.fetch(
    new Request(`https://cloud.test/v1/artifacts/${artifactId}/versions/${await sha256Hex(bytes)}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${who.token}`, "x-bridge-device": who.device, "content-type": "application/json", "x-bridge-room-seq": "1" },
      body: bytes,
    }),
  );
  return { status: response.status, body: (await response.json()) as { error?: string } };
}

describe("access", () => {
  it("answers 404 with no secret configured, a wrong one, or none sent", async () => {
    expect((await ops("/v1/ops/artifact-reports", { secret: "nope" })).status).toBe(404);
    expect((await ops("/v1/ops/artifact-reports", { secret: null })).status).toBe(404);
    expect((await ops("/v1/ops/artifact-reports", { secret: `${SECRET}x` })).status).toBe(404);
    (env as { ABUSE_REVIEWER_SECRET?: string }).ABUSE_REVIEWER_SECRET = undefined;
    expect((await ops("/v1/ops/artifact-reports")).status).toBe(404);
    expect((await ops(`/v1/ops/artifact-reports/arep_${"a".repeat(24)}/resolve`, { method: "POST", body: { action: "dismiss" } })).status).toBe(404);
  });

  it("answers the plain 404 to a wrong method, with or without the secret, never 405", async () => {
    for (const secret of [SECRET, null]) {
      const post = await ops("/v1/ops/artifact-reports", { method: "POST", body: {}, secret });
      expect(post.status).toBe(404);
      expect(post.headers.get("allow")).toBeNull();
      const get = await ops(`/v1/ops/artifact-reports/arep_${"a".repeat(24)}/resolve`, { secret });
      expect(get.status).toBe(404);
      expect(get.headers.get("allow")).toBeNull();
    }
  });
});

describe("triage", () => {
  it("lists open personal reports only, never an organization's", async () => {
    const alice = await fixture.person("alice");
    const art = await sharedPage(alice);
    const mine = await fileReport(art);
    const org = await fixture.organization();
    const orgReport = await fileReport(art, org.id);
    const listed = (await (await ops("/v1/ops/artifact-reports")).json()) as { reports: { id: string; open_on_artifact: number }[] };
    const ids = listed.reports.map((report) => report.id);
    expect(ids).toContain(mine);
    expect(ids).not.toContain(orgReport);
    expect((await ops(`/v1/ops/artifact-reports/${orgReport}/resolve`, { method: "POST", body: { action: "dismiss" } })).status).toBe(404);
    expect((await ops("/v1/ops/artifact-reports?status=bogus")).status).toBe(400);
  });

  it("drops a report whose owner joined an organization, and refuses unknown query keys", async () => {
    const alice = await fixture.person("alice");
    const art = await sharedPage(alice);
    const id = await fileReport(art);
    const org = await fixture.organization();
    await env.DB.prepare("UPDATE owners SET org_id = ?2 WHERE id = ?1").bind(alice.ownerId, org.id).run();
    const listed = (await (await ops(`/v1/ops/artifact-reports?artifact=${art}`)).json()) as { reports: { id: string }[] };
    expect(listed.reports.map((report) => report.id)).not.toContain(id);
    expect((await ops("/v1/ops/artifact-reports?statuz=open")).status).toBe(400);
    expect((await ops("/v1/ops/artifact-reports?before=nope")).status).toBe(400);
  });

  it("pages past 200 reports and filters by artifact", async () => {
    const alice = await fixture.person("alice");
    const art = await sharedPage(alice);
    const other = await sharedPage(alice);
    const statement = env.DB.prepare(
      "INSERT INTO artifact_reports (id, artifact_id, org_id, reason, detail, reporter_ip_hash, status, created_at) VALUES (?1, ?2, NULL, 'other', '', ?3, 'open', ?4)",
    );
    await env.DB.batch(
      Array.from({ length: 201 }, (_, i) =>
        statement.bind(`arep_${String(i).padStart(24, "0")}`, art, i.toString(16).padStart(64, "0"), new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString()),
      ),
    );
    const otherReport = await fileReport(other);
    const first = (await (await ops(`/v1/ops/artifact-reports?artifact=${art}`)).json()) as { reports: { id: string }[]; next_before: string | null };
    expect(first.reports).toHaveLength(200);
    expect(first.reports.map((report) => report.id)).not.toContain(otherReport);
    expect(first.next_before).toBeTruthy();
    const second = (await (await ops(`/v1/ops/artifact-reports?artifact=${art}&before=${encodeURIComponent(first.next_before ?? "")}`)).json()) as {
      reports: { id: string }[];
      next_before: string | null;
    };
    expect(second.reports.map((report) => report.id)).toEqual([`arep_${"0".repeat(24)}`]);
    expect(second.next_before).toBeNull();
  });

  it("dismisses one report", async () => {
    const alice = await fixture.person("alice");
    const art = await sharedPage(alice);
    const id = await fileReport(art);
    const response = await ops(`/v1/ops/artifact-reports/${id}/resolve`, { method: "POST", body: { action: "dismiss" } });
    expect(await response.json()).toEqual({ status: "dismissed" });
    expect(await count("artifact_reports", "id = ? AND status = 'dismissed' AND resolved_by = 'ops'", id)).toBe(1);
    expect(await count("artifacts", "id = ? AND takedown_at IS NULL", art)).toBe(1);
  });

  it("takes the page down, actions every open report on it, and locks the owner out of republishing", async () => {
    const alice = await fixture.person("alice");
    const art = await sharedPage(alice);
    expect((await publish(alice, art)).status).toBe(201);
    const first = await fileReport(art);
    const second = await fileReport(art, null, "malware");
    const epoch = await env.DB.prepare("SELECT grant_epoch FROM artifacts WHERE id = ?").bind(art).first<{ grant_epoch: number }>();
    expect((await ops(`/v1/ops/artifact-reports/${first}/resolve`, { method: "POST", body: { action: "takedown" } })).status).toBe(400);
    const response = await ops(`/v1/ops/artifact-reports/${first}/resolve`, { method: "POST", body: { action: "takedown", reason: "Phishing for bank logins" } });
    expect(await response.json()).toEqual({ status: "actioned", taken_down: true });
    const row = await env.DB.prepare("SELECT takedown_at, takedown_by, takedown_reason, grant_epoch FROM artifacts WHERE id = ?").bind(art).first<Record<string, unknown>>();
    expect(row?.takedown_at).toBeTruthy();
    expect(row?.takedown_by).toBeNull();
    expect(row?.takedown_reason).toBe("Phishing for bank logins");
    expect(row?.grant_epoch).toBe((epoch?.grant_epoch ?? 0) + 1);
    expect(await count("artifact_reports", "artifact_id = ? AND status = 'actioned'", art)).toBe(2);
    expect(await count("audit_events", "action = 'artifact.takedown' AND target_id = ? AND actor_person_id IS NULL", art)).toBe(1);
    const again = await publish(alice, art);
    expect(again.status).toBe(403);
    expect(again.body.error).toBe("takedown_active");
    // The second report was actioned with the first: resolving it again is a 409 and changes nothing.
    const repeat = await ops(`/v1/ops/artifact-reports/${second}/resolve`, { method: "POST", body: { action: "takedown", reason: "again" } });
    expect(repeat.status).toBe(409);
    expect(await repeat.json()).toMatchObject({ error: "report_resolved" });
    expect(await count("audit_events", "action = 'artifact.takedown' AND target_id = ?", art)).toBe(1);
  });

  it("refuses resolved reports, org-governed and deleted artifacts, and bad reasons", async () => {
    const alice = await fixture.person("alice");
    const art = await sharedPage(alice);
    const dismissed = await fileReport(art);
    expect((await ops(`/v1/ops/artifact-reports/${dismissed}/resolve`, { method: "POST", body: { action: "dismiss" } })).status).toBe(200);
    expect((await ops(`/v1/ops/artifact-reports/${dismissed}/resolve`, { method: "POST", body: { action: "dismiss" } })).status).toBe(409);
    expect((await ops(`/v1/ops/artifact-reports/${dismissed}/resolve`, { method: "POST", body: { action: "takedown", reason: "x" } })).status).toBe(409);
    expect(await count("artifacts", "id = ? AND takedown_at IS NULL", art)).toBe(1);
    const open = await fileReport(art);
    for (const reason of [42, "x".repeat(501), "fine\u001b[2Jnot"]) {
      expect((await ops(`/v1/ops/artifact-reports/${open}/resolve`, { method: "POST", body: { action: "takedown", reason } })).status).toBe(400);
    }
    // The owner joined an organization: its open reports there are the organization's, and ops cannot touch them.
    const orgOpen = await fileReport(art, null, "malware");
    const org = await fixture.organization();
    await env.DB.prepare("UPDATE owners SET org_id = ?2 WHERE id = ?1").bind(alice.ownerId, org.id).run();
    const sibling = await fileReport(art, org.id);
    expect((await ops(`/v1/ops/artifact-reports/${orgOpen}/resolve`, { method: "POST", body: { action: "takedown", reason: "x" } })).status).toBe(404);
    expect(await count("artifacts", "id = ? AND takedown_at IS NULL", art)).toBe(1);
    expect(await count("artifact_reports", "id = ? AND status = 'open'", sibling)).toBe(1);
    await env.DB.prepare("UPDATE owners SET org_id = NULL WHERE id = ?1").bind(alice.ownerId).run();
    await env.DB.prepare("UPDATE artifacts SET deleted_at = ?2 WHERE id = ?1").bind(art, now()).run();
    expect((await ops(`/v1/ops/artifact-reports/${open}/resolve`, { method: "POST", body: { action: "takedown", reason: "x" } })).status).toBe(404);
  });

  it("changes nothing when a dismiss, a delete or an org join lands between the checks and the takedown", async () => {
    const alice = await fixture.person("alice");
    const art = await sharedPage(alice);
    const dismissed = await fileReport(art);
    let race = raceBeforeBatch(() => env.DB.prepare("UPDATE artifact_reports SET status = 'dismissed' WHERE id = ?1").bind(dismissed).run());
    expect((await takedown(dismissed)).status).toBe(409);
    expect(await count("artifacts", "id = ? AND takedown_at IS NULL", art)).toBe(1);
    expect(await count("artifact_reports", "id = ? AND status = 'dismissed'", dismissed)).toBe(1);
    race.mockRestore();

    const gone = await sharedPage(alice);
    const onGone = await fileReport(gone);
    race = raceBeforeBatch(() => env.DB.prepare("UPDATE artifacts SET deleted_at = ?2 WHERE id = ?1").bind(gone, now()).run());
    expect((await takedown(onGone)).status).toBe(404);
    expect(await count("artifact_reports", "id = ? AND status = 'open'", onGone)).toBe(1);
    race.mockRestore();

    const joined = await sharedPage(alice);
    const onJoined = await fileReport(joined);
    const org = await fixture.organization();
    race = raceBeforeBatch(() => env.DB.prepare("UPDATE owners SET org_id = ?2 WHERE id = ?1").bind(alice.ownerId, org.id).run());
    expect((await takedown(onJoined)).status).toBe(404);
    expect(await count("artifacts", "id = ? AND takedown_at IS NULL", joined)).toBe(1);
    expect(await count("audit_events", "action = 'artifact.takedown' AND target_id = ?", joined)).toBe(0);
    race.mockRestore();
  });

  it("accepts a secret with a trailing newline, and never a padded short one", async () => {
    (env as { ABUSE_REVIEWER_SECRET?: string }).ABUSE_REVIEWER_SECRET = `${SECRET}\n`;
    expect((await ops("/v1/ops/artifact-reports")).status).toBe(200);
    (env as { ABUSE_REVIEWER_SECRET?: string }).ABUSE_REVIEWER_SECRET = `short${" ".repeat(40)}`;
    expect((await ops("/v1/ops/artifact-reports", { secret: "short" })).status).toBe(404);
  });

  it("purges the page's tags, and a delete then a new artifact on the same page stays down", async () => {
    const alice = await fixture.person("alice");
    const pageId = newPageId();
    const art = await sharedPage(alice, alice.ownerId, pageId);
    const id = await fileReport(art);
    const purges = recordPurges();
    try {
      const response = await ops(`/v1/ops/artifact-reports/${id}/resolve`, { method: "POST", body: { action: "takedown", reason: "Phishing" } });
      expect(response.status).toBe(200);
      expect(purges.tags.flat()).toContain(`a:${art}`);
    } finally {
      purges.stop();
    }
    const deleted = await call(`/v1/artifacts/${art}`, { method: "DELETE", token: alice.token, device: alice.device });
    expect(deleted.status).toBeLessThan(300);
    const remade = await callJson<{ error?: string }>(`/v1/pages/${pageId}/artifact`, { method: "POST", token: alice.token, device: alice.device });
    expect(remade.status).toBe(403);
    expect(remade.body.error).toBe("takedown_active");
  });
});
