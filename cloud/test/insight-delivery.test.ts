// The org digest's deliveries (#1437, C9 and C10): one per channel for an
// organization report and none for a team's or a person's, the Slack text and
// the signed webhook body, retry with the budget alerts' backoff, and a
// delivery dropped when its channel is removed.

import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { DELIVERY_ATTEMPTS, signatureOf } from "../src/budgets";
import type { OrgTelemetry } from "../src/org-telemetry";
import { callJson } from "./helpers";
import { as, context, insightWorld, post, report, SLACK, storeOf } from "./insight-world";
import type { Org } from "./org-fixture";

const { world } = insightWorld();

const HOOK = "https://hooks.example.test/bridge/insights";

interface Sent {
  url: string;
  headers: Headers;
  body: string;
}

/** Captures every outbound call; `status` answers each by URL and attempt. */
function outbound(status: (url: string, n: number) => number = () => 200) {
  const sent: Sent[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    sent.push({ url, headers: new Headers(init?.headers), body: String(init?.body) });
    return new Response("ok", { status: status(url, sent.filter((item) => item.url === url).length) });
  });
  return sent;
}

async function channels(org: Org, list: { kind: string; url: string }[]) {
  const put = await callJson<{ signing_secrets: { channel_id: string; secret: string }[] }>(`/v1/organizations/${org.id}/insights/settings`, {
    method: "PUT",
    ...as(org.owner),
    body: { channels: list },
  });
  expect(put.status, JSON.stringify(put.body)).toBe(200);
  return put.body;
}

const deliveries = (orgId: string) =>
  runInDurableObject(storeOf(orgId), (_instance: OrgTelemetry, state) =>
    state.storage.sql.exec("SELECT kind, status, attempts, next_at FROM insight_deliveries ORDER BY kind").toArray(),
  ) as Promise<{ kind: string; status: string; attempts: number; next_at: number }[]>;

async function orgReport(org: Org, headline = "Quiet in Acme") {
  const whole = await context(org, org.owner, "org");
  return post(org, org.owner, whole.body.context_id, report("Usage was steady.", headline));
}

describe("the org digest's deliveries", () => {
  it("queue one per channel for an organization report and none for a team's or a person's", async () => {
    const { org, ada } = await world();
    await channels(org, [{ kind: "slack", url: SLACK }, { kind: "webhook", url: HOOK }]);
    const team = await context(org, org.owner, `team:${org.teamA}`);
    expect((await post(org, org.owner, team.body.context_id)).body.delivering).toBe(0);
    const person = await context(org, org.owner, `person:${ada.sub}`);
    expect((await post(org, org.owner, person.body.context_id)).body.delivering).toBe(0);
    expect((await orgReport(org)).body.delivering).toBe(2);
    expect((await deliveries(org.id)).map((row) => [row.kind, row.status])).toEqual([["slack", "pending"], ["webhook", "pending"]]);
  });

  it("send the report's text to Slack and a signed insight.generated body to a webhook", async () => {
    const { org } = await world();
    const { signing_secrets } = await channels(org, [{ kind: "slack", url: SLACK }, { kind: "webhook", url: HOOK }]);
    const posted = await orgReport(org, "Spend held steady");
    const sent = outbound();
    expect(await storeOf(org.id).runInsightDeliveries(org.id, Date.now())).toEqual({ sent: 2, failed: 0 });

    const slack = JSON.parse(sent.find((item) => item.url === SLACK)?.body ?? "{}") as { text: string };
    expect(slack.text).toContain("Bridge digest: Spend held steady");
    expect(slack.text).toContain("Usage was steady.");
    expect(slack.text).toContain(`https://admin.test/${org.id}/insights`);

    const hook = sent.find((item) => item.url === HOOK) as Sent;
    expect(hook.headers.get("bridge-event")).toBe("insight.generated");
    const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(hook.headers.get("bridge-signature") ?? "") ?? [];
    expect(v1).toBe(await signatureOf(signing_secrets[0]?.secret as string, Number(t), hook.body));
    const insight = posted.body.insight;
    expect(JSON.parse(hook.body)).toEqual({
      type: "insight.generated",
      insight_id: insight?.insight_id,
      scope: "org",
      period: insight?.period,
      headline: "Spend held steady",
      summary: "Usage was steady.",
    });
    expect(hook.body).not.toContain("@example.org");
    expect((await deliveries(org.id)).map((row) => [row.kind, row.status, row.attempts])).toEqual([["slack", "delivered", 1], ["webhook", "delivered", 1]]);
  });

  it("retry a failed delivery with the budget alerts' backoff and give up after the same attempts", async () => {
    const { org } = await world();
    await channels(org, [{ kind: "slack", url: SLACK }]);
    await orgReport(org);
    const sent = outbound(() => 500);
    let now = Date.now();
    expect(await storeOf(org.id).runInsightDeliveries(org.id, now)).toEqual({ sent: 0, failed: 1 });
    let [row] = await deliveries(org.id);
    expect(row).toMatchObject({ status: "pending", attempts: 1 });
    expect(row?.next_at).toBeGreaterThan(now);
    // Not again before its time.
    expect(await storeOf(org.id).runInsightDeliveries(org.id, now)).toEqual({ sent: 0, failed: 0 });
    for (let attempt = 2; attempt <= DELIVERY_ATTEMPTS; attempt += 1) {
      now = (row?.next_at ?? now) + 1;
      expect(await storeOf(org.id).runInsightDeliveries(org.id, now)).toEqual({ sent: 0, failed: 1 });
      [row] = await deliveries(org.id);
    }
    expect(row).toMatchObject({ status: "failed", attempts: DELIVERY_ATTEMPTS });
    expect(await storeOf(org.id).runInsightDeliveries(org.id, now + 86_400_000)).toEqual({ sent: 0, failed: 0 });
    expect(sent).toHaveLength(DELIVERY_ATTEMPTS);
  });

  it("drop a pending delivery whose channel was removed", async () => {
    const { org } = await world();
    await channels(org, [{ kind: "slack", url: SLACK }]);
    await orgReport(org);
    await channels(org, []);
    const sent = outbound();
    expect(await storeOf(org.id).runInsightDeliveries(org.id, Date.now())).toEqual({ sent: 0, failed: 0 });
    expect((await deliveries(org.id)).map((row) => row.status)).toEqual(["dropped"]);
    expect(sent).toHaveLength(0);
  });

  it("clear a channel's last failure only by a delivery on that channel", async () => {
    const { org } = await world();
    await channels(org, [{ kind: "slack", url: SLACK }, { kind: "webhook", url: HOOK }]);
    await orgReport(org, "First");
    outbound((url) => (url === HOOK ? 500 : 200));
    expect(await storeOf(org.id).runInsightDeliveries(org.id, Date.now())).toEqual({ sent: 1, failed: 1 });
    const failing = await storeOf(org.id).insightSettings(org.id);
    expect(failing).toMatchObject({ last_failure: { kind: "webhook" } });
    // A later Slack delivery goes out while the webhook still waits to retry.
    await orgReport(org, "Second");
    await runInDurableObject(storeOf(org.id), (_instance: OrgTelemetry, state) => {
      state.storage.sql.exec("UPDATE insight_deliveries SET next_at = next_at + 86400000 WHERE kind = 'webhook'");
    });
    // The store's own alarm may send it first; either way it goes out.
    await storeOf(org.id).runInsightDeliveries(org.id, Date.now());
    expect((await deliveries(org.id)).map((row) => [row.kind, row.status])).toEqual([
      ["slack", "delivered"],
      ["slack", "delivered"],
      ["webhook", "pending"],
      ["webhook", "pending"],
    ]);
    expect(await storeOf(org.id).insightSettings(org.id)).toMatchObject({ last_failure: { kind: "webhook" } });
  });
});
