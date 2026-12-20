// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IngestKey } from "../api";
import { claudeCodeSnippet, codexSnippet } from "../ingestSnippets";
import { apiFor, byText, cleanup, click, FakeCloud, inDialog, noReload, ORG, refusal, render, settle, type Sent, type } from "../test/harness";
import { IngestKeysScreen } from "./IngestKeysScreen";

const KEYS = "/v1/organizations/org_1/ingest-keys";
const TOKEN = `bik1.ik_${"a".repeat(24)}.${"S".repeat(43)}`;

const key = (id: string, label: string, extra: Partial<IngestKey> = {}): IngestKey => ({
  id,
  label,
  identity: null,
  repo: null,
  claude_billing: "unknown",
  created_by: "p_owner",
  created_by_name: "Ada",
  created_at: "2026-12-01T09:00:00.000Z",
  last_used_at: null,
  revoked_at: null,
  accepted_events: 0,
  unmatched_events: 0,
  ...extra,
});

function cloud(level = 3) {
  const keys = [
    key("ik_web", "Web CI", { identity: "ci:acme/web", repo: "acme/web", last_used_at: "2026-12-18T10:00:00.000Z", accepted_events: 1234 }),
    key("ik_box", "Linux box", { unmatched_events: 7, claude_billing: "subscription" }),
    key("ik_old", "Old CI", { revoked_at: "2026-12-02T00:00:00.000Z" }),
  ];
  const fake = new FakeCloud()
    .on(`GET ${KEYS}`, () => ({ keys }))
    .on("GET /v1/organizations/org_1/policy", { policy: { version: 1, telemetry_level: level } })
    .on(`POST ${KEYS}`, (sent: Sent) => {
      const made = key("ik_new", (sent.body as { label: string }).label, sent.body as Partial<IngestKey>);
      keys.unshift(made);
      return { key: made, token: TOKEN };
    })
    .on("DELETE /v1/organizations/org_1/ingest-keys/ik_box", () => {
      const box = keys.find((row) => row.id === "ik_box") as IngestKey;
      box.revoked_at = "2026-12-19T00:00:00.000Z";
      return { key: box };
    });
  return fake;
}

const screen = (fake: FakeCloud) => render(<IngestKeysScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
const row = (id: string) => document.querySelector<HTMLElement>(`tr[data-key-id="${id}"]`) as HTMLElement;
const field = (id: string) => document.getElementById(id) as HTMLInputElement;
const snippet = (name: string) => document.querySelector(`[data-snippet="${name}"]`)?.textContent;

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanup();
});

describe("ingest keys", () => {
  it("lists each key with its identity, use and counts, and revoked ones without a revoke", async () => {
    await screen(cloud());
    expect(row("ik_web").textContent).toContain("ci:acme/web");
    expect(row("ik_web").textContent).toContain("acme/web");
    expect(row("ik_web").textContent).toContain("2026-12-18");
    expect(row("ik_web").textContent).toContain("1,234");
    expect(row("ik_box").textContent).toContain("By email");
    expect(row("ik_box").textContent).toContain("Never");
    expect(row("ik_box").textContent).toContain("7");
    expect(row("ik_box").textContent).toContain("Claude Code: Claude plan");
    expect(row("ik_web").textContent).toContain("Claude Code: Not sure");
    expect(row("ik_old").textContent).toContain("Revoked");
    expect(row("ik_old").querySelector("button")).toBeNull();
  });

  it("creates a key and shows its token once, with setup that sends prompts only where they are kept", async () => {
    const fake = cloud(3);
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await screen(fake);
    await click(byText("Create key"));
    await type(field("ingest-label"), "Web CI 2");
    await type(field("ingest-identity"), "ci:acme/web");
    await type(field("ingest-repo"), "Acme/Web");
    // No answer is picked for them: Create waits until they say how their people pay for Claude Code.
    expect(inDialog("Create key").disabled).toBe(true);
    expect(document.querySelectorAll('[data-slot="radio"][data-checked]')).toHaveLength(0);
    await click(document.querySelector('[data-slot="radio"][aria-label="API key"]') as HTMLElement);
    await click(inDialog("Create key"));
    expect(fake.writes().map((sent) => sent.body)).toEqual([{ label: "Web CI 2", identity: "ci:acme/web", repo: "Acme/Web", claude_billing: "api_key" }]);

    expect(document.querySelector("[data-token]")?.textContent).toBe(TOKEN);
    const base = "https://api.test/v1/otlp";
    expect(snippet("Claude Code environment")).toBe(claudeCodeSnippet(base, TOKEN, 3));
    expect(snippet("Claude Code environment")).toContain("OTEL_LOG_USER_PROMPTS=1");
    expect(snippet("Claude Code environment")).toContain("OTEL_METRICS_EXPORTER=none");
    expect(snippet("Codex config.toml")).toBe(codexSnippet(base, TOKEN, 3));
    expect(snippet("Codex config.toml")).toContain(`endpoint = "${base}/v1/logs"`);
    await click(byText("Copy", '[data-slot="dialog-popup"] button'));
    expect(writeText).toHaveBeenCalledWith(TOKEN);

    await click(inDialog("Done"));
    expect(document.body.textContent).not.toContain(TOKEN);
    expect(row("ik_new").textContent).toContain("Web CI 2");
    expect(row("ik_new").textContent).toContain("Claude Code: API key");
  });

  it("leaves prompts out of the setup below Prompts, and says when capture is off", async () => {
    expect(claudeCodeSnippet("https://x/v1/otlp", TOKEN, 2)).toContain("OTEL_LOG_USER_PROMPTS=0");
    expect(codexSnippet("https://x/v1/otlp", TOKEN, 2)).toContain("log_user_prompt = false");
    expect(codexSnippet("https://x/v1/otlp", TOKEN, 4)).toContain("log_user_prompt = true");
    await screen(cloud(0));
    expect(document.body.textContent).toContain("Agent data is off for this organization");
  });

  it("shows only the error when the keys cannot be read, not an empty table", async () => {
    await screen(cloud().on(`GET ${KEYS}`, refusal(500, "internal")));
    expect(document.body.textContent).toContain("Bridge Cloud had a problem");
    expect(document.querySelector("table")).toBeNull();
    expect(document.body.textContent).not.toContain("No keys yet.");
  });

  it("does not tell an admin prompts are not kept when the policy could not be read, and reads it again for the setup", async () => {
    let reads = 0;
    const fake = cloud(3).on("GET /v1/organizations/org_1/policy", () => {
      reads += 1;
      return reads === 1 ? refusal(500, "internal") : { policy: { version: 1, telemetry_level: 3 } };
    });
    let answer: (value: unknown) => void = () => {};
    const held = new Promise((resolve) => (answer = resolve));
    await screen(fake);
    fake.on("GET /v1/organizations/org_1/policy", async () => {
      await held;
      reads += 1;
      return { policy: { version: 1, telemetry_level: 3 } };
    });
    await click(byText("Create key"));
    await type(field("ingest-label"), "Box");
    await click(document.querySelector('[data-slot="radio"][aria-label="API key"]') as HTMLElement);
    await click(inDialog("Create key"));
    // While the level is unknown: prompts left out, and said why.
    expect(document.body.textContent).toContain("could not read the organization's policy");
    expect(document.body.textContent).not.toContain("the organization does not keep them");
    expect(snippet("Claude Code environment")).toContain("OTEL_LOG_USER_PROMPTS=0");
    answer(null);
    await settle();
    expect(reads).toBe(2);
    expect(snippet("Claude Code environment")).toContain("OTEL_LOG_USER_PROMPTS=1");
    expect(document.body.textContent).toContain("Prompts are sent, because the organization keeps them.");
  });

  it("says a copy failed when the browser refuses the clipboard", async () => {
    const writeText = vi.fn(async () => {
      throw new DOMException("denied", "NotAllowedError");
    });
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await screen(cloud());
    await click(byText("Create key"));
    await type(field("ingest-label"), "Box");
    await click(document.querySelector('[data-slot="radio"][aria-label="API key"]') as HTMLElement);
    await click(inDialog("Create key"));
    await click(byText("Copy", '[data-slot="dialog-popup"] button'));
    await settle();
    expect(writeText).toHaveBeenCalledWith(TOKEN);
    expect(byText("Copy failed", '[data-slot="dialog-popup"] button')).toBeTruthy();
  });

  it("revokes a key only after confirming", async () => {
    const fake = cloud();
    await screen(fake);
    await click(byText("Revoke", `tr[data-key-id="ik_box"] button`));
    expect(fake.writes()).toEqual([]);
    expect(document.body.textContent).toContain("Revoke Linux box?");
    await click(inDialog("Revoke key"));
    expect(fake.writes().map((sent) => `${sent.method} ${sent.path}`)).toEqual(["DELETE /v1/organizations/org_1/ingest-keys/ik_box"]);
    expect(row("ik_box").textContent).toContain("Revoked");
  });
});
