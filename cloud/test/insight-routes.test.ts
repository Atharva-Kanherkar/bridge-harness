// Org insights (#1437) through the Worker: who may fetch a context and post or
// read a report (C4, C8), what a digest never holds (C2), the check on every
// post (C6), the digest channels and deliveries (C9, C10), and what an erase or
// a person's deletion leaves (C11).

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { serviceId } from "../src/ingest-keys";
import type { OrgTelemetry, TelemetryEvent } from "../src/org-telemetry";
import { call, callJson } from "./helpers";
import { as, context, insightWorld, list, patchPolicy, post, report, SLACK, storeOf, today, turn, type InsightView } from "./insight-world";
import { join, type Person } from "./org-fixture";

const { world } = insightWorld();

/** A digest's line counting people by status. */
const statuses = (digest: string) => digest.split("\n").find((line) => line.startsWith("People by status:"));

describe("who may fetch a context (C4, C5)", () => {
  it("follows telemetry access: org admins any scope, a team admin their subtree, a member themselves", async () => {
    const { org, ada, other } = await world();
    const cases: [Person, string, number][] = [
      [org.owner, "org", 200],
      [org.admin, `team:${org.teamA}`, 200],
      [org.admin, `person:${org.member.sub}`, 200],
      [org.teamAdmin, "org", 404],
      [org.teamAdmin, `team:${org.teamA}`, 200],
      [org.teamAdmin, `team:${org.teamB}`, 404],
      [org.teamAdmin, `person:${ada.sub}`, 200],
      [org.teamAdmin, `person:${org.member.sub}`, 404],
      [org.member, "org", 404],
      [org.member, `team:${org.teamA}`, 404],
      [org.member, `person:${org.member.sub}`, 200],
      [org.member, `person:${ada.sub}`, 404],
      [other.owner, "org", 404],
      [org.owner, `team:own_${"0".repeat(32)}`, 404],
      [org.owner, "person:user_nobody", 404],
    ];
    for (const [who, scope, status] of cases) {
      expect((await context(org, who, scope)).status, `${who.sub} ${scope}`).toBe(status);
    }
    expect((await context(org, org.owner, "everyone")).status).toBe(400);
    expect((await context(org, org.owner, "org", "&from=2026-01-01&to=2026-03-01")).status).toBe(400);
  });

  it("answers 409 at capture level 0, after access is decided", async () => {
    const { org } = await world();
    await patchPolicy(org, { telemetry_level: 0 });
    const off = await context(org, org.owner, "org");
    expect([off.status, off.body.error]).toEqual([409, "insight_telemetry_off"]);
    expect((await context(org, org.teamAdmin, "org")).status).toBe(404);
  });
});

describe("what a digest holds (C1, C2)", () => {
  it("names nobody: no person id, name or email, only labels, while teams keep their names", async () => {
    const { org, ada } = await world();
    const got = await context(org, org.owner, "org");
    expect(got.status).toBe(200);
    const { digest, labels } = got.body;
    for (const who of [org.owner, org.admin, org.teamAdmin, org.member, ada]) {
      expect(digest).not.toContain(who.sub);
      expect(digest).not.toContain(`Name ${who.sub}`);
    }
    expect(digest).not.toContain("@");
    expect(JSON.stringify(got.body)).not.toContain(ada.sub);
    expect(labels.length).toBeGreaterThanOrEqual(2);
    for (const label of labels) expect(label).toMatch(/^Person \d+$/);
    expect(digest).toContain("Scope: the organization, Acme.");
    expect(digest).toContain("- Billed spend (API keys): $3.50 (previous period $0.00, new this period)");
    expect(digest).toContain("- A: 2 members;");
    // Ada spent the most, so Ada is Person 1.
    expect(digest).toMatch(/- Person 1 \(active\): 1 sessions; 1,000 tokens; billed \$2\.50;/);
  });

  it("labels only the people it prints, so a label past the list resolves to no one", async () => {
    const { org } = await world();
    // Fifteen more managed people who never reported: twenty in all, fifteen listed.
    for (let n = 0; n < 15; n += 1) {
      const id = `user_quiet_${String(n).padStart(2, "0")}`;
      await env.DB.prepare("INSERT INTO persons (id, managed_org_id, created_at) VALUES (?1, ?2, ?3)").bind(id, org.id, new Date().toISOString()).run();
      await join(org, { sub: id } as Person, org.ownerId);
    }
    const got = await context(org, org.owner, "org");
    expect(got.body.digest).toContain("- 5 more people not listed");
    expect(got.body.labels).toEqual(Array.from({ length: 15 }, (_, n) => `Person ${n + 1}`));
    const named = await post(org, org.owner, got.body.context_id, report("Person 20 never reported."));
    expect([named.status, named.body.people]).toEqual([422, ["Person 20"]]);
  });

  it("counts a team's managed people and anyone with usage, not unmanaged members who never report", async () => {
    const { org } = await world();
    const before = await context(org, org.owner, `team:${org.teamA}`);
    await env.DB.prepare("INSERT INTO persons (id, created_at) VALUES ('user_guest', ?1)").bind(new Date().toISOString()).run();
    await join(org, { sub: "user_guest" } as Person, org.teamA);
    const after = await context(org, org.owner, `team:${org.teamA}`);
    expect(after.body.labels).toEqual(before.body.labels);
    expect(statuses(after.body.digest)).toEqual(statuses(before.body.digest));
  });

  it("keeps a person scope to that person", async () => {
    const { org } = await world();
    const got = await context(org, org.member, `person:${org.member.sub}`);
    expect(got.body.labels).toEqual(["Person 1"]);
    expect(got.body.digest).toContain("Scope: one person, Person 1.");
    expect(got.body.digest).toContain("- Billed spend (API keys): $1.00");
    expect(got.body.digest).not.toContain("Teams:");
  });
});

describe("posting a report (C6)", () => {
  it("names a service row by its key's identity, as the People list does", async () => {
    const { org } = await world();
    const made = await callJson<{ key: { id: string } }>(`/v1/organizations/${org.id}/ingest-keys`, {
      method: "POST",
      ...as(org.owner),
      body: { label: "Web CI", identity: "ci:acme/web" },
    });
    expect(made.status).toBe(201);
    const service = await serviceId(org.id, "ci:acme/web");
    const from = { orgId: org.id, personId: service, deviceId: `otlp:${made.body.key.id}`, teamIds: [], level: 2 as const };
    const events = turn(9_000_000, "s_ci").map((event) => ({ ...event, event_id: crypto.randomUUID(), origin: "otlp" }) as TelemetryEvent);
    expect(await storeOf(org.id).ingest(from, events)).toEqual({ accepted: 2, duplicates: 0 });
    const got = await context(org, org.owner, "org");
    const posted = await post(org, org.owner, got.body.context_id);
    expect(posted.status, JSON.stringify(posted.body)).toBe(201);
    const names = Object.values(posted.body.insight?.names ?? {});
    expect(names).toContainEqual({ person_id: service, name: "ci:acme/web" });
  });

  it("stores a checked report once, by the person who fetched the context, and audits it without its text", async () => {
    const { org, ada } = await world();
    const got = await context(org, org.owner, "org");
    expect((await post(org, org.admin, got.body.context_id)).status).toBe(404);
    const posted = await post(org, org.owner, got.body.context_id, report("Person 1 spent $2.50 of the $3.50 billed."));
    expect(posted.status, JSON.stringify(posted.body)).toBe(201);
    expect(posted.body.insight).toMatchObject({ scope: "org", scope_name: "Acme", period: { from: today(), to: today() } });
    expect(posted.body.insight?.names["Person 1"]).toEqual({ person_id: ada.sub, name: `Name ${ada.sub}` });
    const again = await post(org, org.owner, got.body.context_id);
    expect([again.status, again.body.error]).toEqual([404, "insight_context_not_found"]);

    const { results } = await env.DB.prepare("SELECT action, detail FROM audit_events WHERE org_id = ?1 AND action LIKE 'insight.%'")
      .bind(org.id)
      .all<{ action: string; detail: string }>();
    expect(results.map((row) => row.action)).toEqual(["insight.generate"]);
    expect(results[0]?.detail).not.toContain("spent");
    expect(JSON.parse(results[0]?.detail ?? "{}")).toMatchObject({ scope: "org", harness: "claude", model: "claude-haiku-5-5" });
  });

  it("refuses an invented figure, an unknown person and a bad shape with 422, storing nothing", async () => {
    const { org } = await world();
    const got = await context(org, org.owner, "org");
    const invented = await post(org, org.owner, got.body.context_id, report("Billed spend rose 41% to $9.99."));
    expect([invented.status, invented.body.error, invented.body.numbers]).toEqual([422, "insight_unsupported", ["9.99", "41"]]);
    const stranger = await post(org, org.owner, got.body.context_id, report("Person 40 ran everything."));
    expect([stranger.status, stranger.body.people]).toEqual([422, ["Person 40"]]);
    const shape = await post(org, org.owner, got.body.context_id, { ...report(), extra: true });
    expect([shape.status, shape.body.reason]).toEqual([422, "The report must have exactly headline, summary, highlights, risks and recommendations."]);
    expect((await list(org, org.owner)).body.insights).toEqual([]);
    // The context is still good after refusals.
    expect((await post(org, org.owner, got.body.context_id)).status).toBe(201);
  });

  it("replaces a report for the same scope and period", async () => {
    const { org } = await world();
    for (const headline of ["First", "Second"]) {
      const got = await context(org, org.owner, "org");
      expect((await post(org, org.owner, got.body.context_id, report("Usage was steady.", headline))).status).toBe(201);
    }
    expect((await list(org, org.owner)).body.insights.map((item) => item.report.headline)).toEqual(["Second"]);
  });

  it("answers 404 for someone else's context before reading the report, and 409 once telemetry is off", async () => {
    const { org } = await world();
    const got = await context(org, org.owner, "org");
    const bad = { ...report(), extra: true };
    expect((await post(org, org.admin, got.body.context_id, bad)).status).toBe(404);
    expect((await post(org, org.owner, "ictx_00000000000000000000000000000000", bad)).status).toBe(404);
    await patchPolicy(org, { telemetry_level: 0 });
    const off = await post(org, org.owner, got.body.context_id);
    expect([off.status, off.body.error]).toEqual([409, "insight_telemetry_off"]);
    await patchPolicy(org, { telemetry_level: 1 });
    expect((await list(org, org.owner)).body.insights).toEqual([]);
  });

  it("refuses a context whose author lost the scope since", async () => {
    const { org } = await world();
    const got = await context(org, org.teamAdmin, `team:${org.teamA}`);
    await env.DB.prepare("UPDATE memberships SET role = 'member' WHERE owner_id = ?1 AND person_id = ?2").bind(org.teamA, org.teamAdmin.sub).run();
    expect((await post(org, org.teamAdmin, got.body.context_id)).status).toBe(404);
  });
});

describe("who reads reports (C7, C8)", () => {
  it("lists only readable scopes and names only people the reader may see", async () => {
    const { org, ada } = await world();
    for (const [who, scope] of [
      [org.owner, "org"],
      [org.owner, `team:${org.teamB}`],
      [org.teamAdmin, `team:${org.teamA}`],
      [org.member, `person:${org.member.sub}`],
    ] as const) {
      const got = await context(org, who, scope);
      expect((await post(org, who, got.body.context_id)).status, scope).toBe(201);
    }
    const scopes = async (who: Person) => (await list(org, who)).body.insights.map((item) => item.scope).toSorted();
    expect(await scopes(org.admin)).toEqual(["org", `person:${org.member.sub}`, `team:${org.teamA}`, `team:${org.teamB}`].toSorted());
    expect(await scopes(org.teamAdmin)).toEqual([`team:${org.teamA}`]);
    expect(await scopes(org.member)).toEqual([`person:${org.member.sub}`]);
    expect((await list(org, org.teamAdmin, "?scope=org")).status).toBe(404);
    expect((await list(org, org.owner, `?scope=team:${org.teamB}`)).body.insights.map((item) => item.scope)).toEqual([`team:${org.teamB}`]);

    const orgReport = (await list(org, org.admin, "?scope=org")).body.insights[0] as InsightView;
    expect(Object.values(orgReport.names).map((row) => row.person_id)).toContain(ada.sub);
    expect((await callJson(`/v1/organizations/${org.id}/insights/${orgReport.insight_id}`, as(org.teamAdmin))).status).toBe(404);
    expect((await callJson(`/v1/organizations/${org.id}/insights/${orgReport.insight_id}`, as(org.owner))).status).toBe(200);
  });

  it("gives a member the reports of what is shared with them, but none that mentions a person", async () => {
    const { org, ada } = await world();
    const write = async (who: Person, scope: string, summary: string) => {
      const posted = await post(org, who, (await context(org, who, scope)).body.context_id, report(summary));
      expect(posted.status, JSON.stringify(posted.body)).toBe(201);
      return posted.body.insight?.insight_id ?? "";
    };
    const scopes = async () => (await list(org, ada)).body.insights.map((item) => item.scope).toSorted();
    const open = async (id: string) => (await callJson(`/v1/organizations/${org.id}/insights/${id}`, as(ada))).status;
    const whole = await write(org.owner, "org", "Billed spend was $3.50.");
    const team = await write(org.owner, `team:${org.teamA}`, "Work was steady.");
    await write(org.owner, `team:${org.teamB}`, "Work was steady.");
    await patchPolicy(org, { telemetry_member_visibility: "own" });
    expect(await scopes()).toEqual([]);
    expect([await open(whole), await open(team)]).toEqual([404, 404]);
    await patchPolicy(org, { telemetry_member_visibility: "team_totals" });
    expect(await scopes()).toEqual([`team:${org.teamA}`]);
    expect((await list(org, ada, "?scope=org")).status).toBe(404);
    await patchPolicy(org, { telemetry_member_visibility: "org_totals" });
    expect(await scopes()).toEqual(["org", `team:${org.teamA}`].toSorted());
    expect([await open(whole), await open(team)]).toEqual([200, 200]);

    const named = await write(org.owner, "org", "Person 1 spent $2.50 of the $3.50 billed.");
    expect(await scopes()).toEqual([`team:${org.teamA}`]);
    expect(await open(named)).toBe(404);
    expect((await list(org, org.owner, "?scope=org")).body.insights).toHaveLength(1);
  });

  it("pages newest period first", async () => {
    const { org } = await world();
    for (const day of ["2026-11-01", "2026-11-02", "2026-11-03"]) {
      const got = await context(org, org.owner, "org", `&from=${day}&to=${day}`);
      expect((await post(org, org.owner, got.body.context_id)).status).toBe(201);
    }
    const first = await list(org, org.owner, "?limit=2");
    expect(first.body.insights.map((item) => item.period.to)).toEqual(["2026-11-03", "2026-11-02"]);
    const second = await list(org, org.owner, `?limit=2&cursor=${first.body.next_cursor}`);
    expect(second.body.insights.map((item) => item.period.to)).toEqual(["2026-11-01"]);
    expect(second.body.next_cursor).toBeNull();
    expect((await list(org, org.owner, "?cursor=nope")).status).toBe(400);
  });
});

describe("the digest channels (C9, C10)", () => {
  it("are an org admin's, and an org report goes to each once while team reports go nowhere", async () => {
    const { org } = await world();
    for (const who of [org.teamAdmin, org.member]) {
      expect((await call(`/v1/organizations/${org.id}/insights/settings`, as(who))).status).toBe(404);
    }
    const put = await callJson<{ channels: { kind: string; hint?: string }[] }>(`/v1/organizations/${org.id}/insights/settings`, {
      method: "PUT",
      ...as(org.owner),
      body: { channels: [{ kind: "slack", url: SLACK }] },
    });
    expect(put.status).toBe(200);
    expect(JSON.stringify(put.body)).not.toContain("insightroutesecret");
    expect(put.body.channels[0]?.kind).toBe("slack");

    const sent: { url: string; body: string }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      sent.push({ url: String(input), body: String(init?.body) });
      return new Response("ok");
    });
    const team = await context(org, org.owner, `team:${org.teamA}`);
    expect((await post(org, org.owner, team.body.context_id)).body.delivering).toBe(0);
    const whole = await context(org, org.owner, "org");
    expect((await post(org, org.owner, whole.body.context_id, report("Usage was steady.", "Quiet in Acme"))).body.delivering).toBe(1);
    expect(await storeOf(org.id).runInsightDeliveries(org.id, Date.now())).toEqual({ sent: 1, failed: 0 });
    expect(await storeOf(org.id).runInsightDeliveries(org.id, Date.now())).toEqual({ sent: 0, failed: 0 });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe(SLACK);
    const text = (JSON.parse(sent[0]?.body ?? "{}") as { text: string }).text;
    expect(text).toContain("Bridge digest: Quiet in Acme");
    expect(text).toContain(`https://admin.test/${org.id}/insights`);

    const { results } = await env.DB.prepare("SELECT detail FROM audit_events WHERE org_id = ?1 AND action = 'insight.settings'").bind(org.id).all<{ detail: string }>();
    expect(results.map((row) => JSON.parse(row.detail))).toEqual([{ channels: ["slack"] }]);
  });
});

describe("erase and person deletion (C11)", () => {
  it("an erase deletes every report and context", async () => {
    const { org } = await world();
    const got = await context(org, org.owner, "org");
    expect((await post(org, org.owner, got.body.context_id)).status).toBe(201);
    const pending = await context(org, org.owner, "org");
    const erased = await call(`/v1/organizations/${org.id}/telemetry:erase`, { method: "POST", ...as(org.owner), body: { confirm: "Acme" } });
    expect(erased.status).toBe(200);
    expect((await list(org, org.owner)).body.insights).toEqual([]);
    expect((await post(org, org.owner, pending.body.context_id)).status).toBe(404);
  });

  it("a person's deletion removes their own reports and their name from every label", async () => {
    const { org, ada } = await world();
    const whole = await context(org, org.owner, "org");
    expect((await post(org, org.owner, whole.body.context_id)).status).toBe(201);
    const theirs = await context(org, org.owner, `person:${ada.sub}`);
    expect((await post(org, org.owner, theirs.body.context_id)).status).toBe(201);
    const deleted = await call(`/v1/organizations/${org.id}/telemetry/people/${encodeURIComponent(ada.sub)}`, { method: "DELETE", ...as(org.owner) });
    expect(deleted.status).toBe(200);
    const left = (await list(org, org.owner)).body.insights;
    expect(left.map((item) => item.scope)).toEqual(["org"]);
    expect(Object.values(left[0]?.names ?? {}).map((row) => row.person_id)).not.toContain(ada.sub);
  });

  it("a person's deletion takes their name off reports they generated and drops contexts they fetched", async () => {
    const { org } = await world();
    const theirs = await context(org, org.admin, "org");
    expect((await post(org, org.admin, theirs.body.context_id)).status).toBe(201);
    const pending = await context(org, org.admin, `team:${org.teamA}`);
    const deleted = await call(`/v1/organizations/${org.id}/telemetry/people/${encodeURIComponent(org.admin.sub)}`, { method: "DELETE", ...as(org.owner) });
    expect(deleted.status).toBe(200);
    const [kept] = (await list(org, org.owner)).body.insights;
    expect(kept?.created_by.person_id).toMatch(/^deleted_[0-9a-f]{16}$/);
    expect(kept?.created_by.name).toBeNull();
    const left = await runInDurableObject(storeOf(org.id), (_instance: OrgTelemetry, state) =>
      state.storage.sql.exec("SELECT context_id FROM insight_contexts WHERE context_id = ?", pending.body.context_id).toArray(),
    );
    expect(left).toEqual([]);
  });
});
