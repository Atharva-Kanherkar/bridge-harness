// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Runner } from "../api";
import { apiFor, byText, cleanup, click, FakeCloud, inDialog, ORG, refusal, render } from "../test/harness";
import { RunnersScreen } from "./RunnersScreen";

const RUNNERS: Runner[] = [
  {
    id: "rnr_1",
    name: "vpc-runner-1",
    labels: ["linux", "x64"],
    providers: ["vpcRunner"],
    credential_sources: ["api_key", "cloud_provider"],
    registered_at: "2026-12-06T08:00:00.000Z",
    last_seen_at: "2026-12-06T09:00:00.000Z",
    online: true,
    jobs: [{ id: "job_1", run_id: "run-onboarding", task_id: "task-receipts", attempt: 1, lease_expires_at: "2026-12-06T09:01:00.000Z" }],
  },
  {
    id: "rnr_2",
    name: "microvm-host",
    labels: [],
    providers: ["cloudMicrovm", "container"],
    credential_sources: ["api_key"],
    registered_at: "2026-12-05T08:00:00.000Z",
    last_seen_at: "2026-12-05T10:00:00.000Z",
    online: false,
    jobs: [],
  },
];

afterEach(cleanup);

describe("runners", () => {
  it("lists runners with their state, labels, providers, credential sources and current job", async () => {
    const fake = new FakeCloud().on("GET /v1/organizations/org_1/factory/runners", { runners: RUNNERS });
    await render(<RunnersScreen api={apiFor(fake)} org={ORG} selfId="p_self" />);
    const rows = [...document.querySelectorAll('[aria-label="Runners"] > li')];
    expect(rows.map((row) => row.getAttribute("aria-label"))).toEqual(["vpc-runner-1", "microvm-host"]);
    expect(rows[0]?.textContent).toContain("Online");
    expect(rows[0]?.textContent).toContain("linuxx64");
    expect(rows[0]?.textContent).toContain("VPC runner · API keys, Cloud provider");
    expect(rows[0]?.textContent).toContain("Working on task-receipts of run-onboarding");
    expect(rows[1]?.textContent).toContain("Offline");
    expect(rows[1]?.textContent).toContain("MicroVM, Container · API keys");
    expect(rows[1]?.textContent).toMatch(/Idle, last seen/);
  });

  it("mints a registration token, shows it once and copies it", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const fake = new FakeCloud()
      .on("GET /v1/organizations/org_1/factory/runners", { runners: [] })
      .on("POST /v1/organizations/org_1/factory/runner-tokens", { id: "rtk_1", token: "brt1.secret-token", expires_at: "2026-12-06T10:00:00.000Z" });
    await render(<RunnersScreen api={apiFor(fake)} org={ORG} selfId="p_self" />);
    expect(document.body.textContent).toContain("No runners yet");
    await click(byText("Create registration token"));
    const region = document.querySelector('[aria-label="New registration token"]');
    expect(document.querySelector<HTMLInputElement>('[aria-label="Registration token"]')?.value).toBe("brt1.secret-token");
    expect(region?.textContent).toContain("It works once");
    await click(byText("Copy"));
    expect(writeText).toHaveBeenCalledWith("brt1.secret-token");
    expect(byText("Copied")).toBeTruthy();
    await click(byText("Done"));
    expect(document.querySelector('[aria-label="New registration token"]')).toBeNull();
  });

  it("revokes a runner after a confirm and says its job went back to the queue", async () => {
    let listed = RUNNERS;
    const fake = new FakeCloud()
      .on("GET /v1/organizations/org_1/factory/runners", () => ({ runners: listed }))
      .on("DELETE /v1/organizations/org_1/factory/runners/rnr_1", () => {
        listed = RUNNERS.slice(1);
        return { revoked: true, requeued: 1 };
      });
    await render(<RunnersScreen api={apiFor(fake)} org={ORG} selfId="p_self" />);
    const first = document.querySelector<HTMLElement>('[aria-label="vpc-runner-1"]');
    await click([...first!.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Revoke")!);
    expect(fake.writes()).toHaveLength(0);
    await click(inDialog("Revoke runner"));
    expect(fake.count("DELETE /v1/organizations/org_1/factory/runners/rnr_1")).toBe(1);
    expect(document.querySelector('[role="status"]')?.textContent).toBe("Revoked vpc-runner-1. Its job went back to the queue.");
    expect([...document.querySelectorAll('[aria-label="Runners"] > li')].map((row) => row.getAttribute("aria-label"))).toEqual(["microvm-host"]);
  });

  it("says why when the list or a token cannot be had", async () => {
    const fake = new FakeCloud()
      .on("GET /v1/organizations/org_1/factory/runners", refusal(404, "not_found"))
      .on("POST /v1/organizations/org_1/factory/runner-tokens", refusal(403, "role_required"));
    await render(<RunnersScreen api={apiFor(fake)} org={ORG} selfId="p_self" />);
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("That is no longer there. Reload to see the current state.");
    await click(byText("Create registration token"));
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Your role in this organization does not allow that.");
  });
});
