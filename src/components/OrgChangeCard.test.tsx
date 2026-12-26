// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../api";
import type { OrgChange } from "../types";
import { OrgChangeCard } from "./OrgChangeCard";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ID = "ochg_0123456789abcdef0123456789abcdef";
const change = (overrides: Partial<OrgChange> = {}): OrgChange => ({
  id: ID, sessionId: "session-1", orgId: "org_1", orgName: "Acme", tool: "policy_change", title: "Change the organization's policy",
  harness: "claude", rows: [{ label: "telemetry level", before: "2", after: "1" }], status: "pending", error: null,
  createdAt: "2026-12-22T09:00:00Z", expiresAt: "2026-12-22T09:10:00Z", ...overrides,
});

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

async function show(props: { sessionId?: string; readOnly?: boolean } = { sessionId: "session-1" }) {
  await act(async () => root.render(<OrgChangeCard approvalId={ID} {...props}/>));
}
const button = (label: string) => [...host.querySelectorAll("button")].find(node => node.textContent?.includes(label));

describe("OrgChangeCard", () => {
  it("shows the stored change, each value now and after", async () => {
    vi.spyOn(bridgeApi, "getOrgChange").mockResolvedValue(change());
    await show();
    expect(host.querySelector("[data-org-change]")?.getAttribute("data-org-change")).toBe("pending");
    expect(host.textContent).toContain("Claude asks to change Acme");
    expect(host.textContent).toContain("Change the organization's policy");
    const cells = [...host.querySelectorAll("tbody td")].map(cell => cell.textContent);
    expect(cells).toEqual(["telemetry level", "2", "1"]);
  });

  it("approves once and shows what happened", async () => {
    vi.spyOn(bridgeApi, "getOrgChange").mockResolvedValue(change());
    const decide = vi.spyOn(bridgeApi, "decideOrgChange").mockResolvedValue(change({ status: "approved" }));
    await show();
    await act(async () => button("Approve")?.click());
    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide).toHaveBeenCalledWith(ID, "approve");
    expect(host.textContent).toContain("Changed as approved.");
    expect(button("Approve")).toBeUndefined();
  });

  it("declines, and says when the value moved and nothing was sent", async () => {
    vi.spyOn(bridgeApi, "getOrgChange").mockResolvedValue(change());
    const decide = vi.spyOn(bridgeApi, "decideOrgChange").mockResolvedValue(change({ status: "declined" }));
    await show();
    await act(async () => button("Decline")?.click());
    expect(decide).toHaveBeenCalledWith(ID, "deny");
    expect(host.textContent).toContain("Nothing was changed");

    act(() => root.unmount());
    root = createRoot(host);
    vi.spyOn(bridgeApi, "getOrgChange").mockResolvedValue(change({ status: "moved" }));
    await show();
    expect(host.textContent).toContain("Nothing was sent");
  });

  it("never offers a decision for another chat's change, a gone change, or a read-only view", async () => {
    vi.spyOn(bridgeApi, "getOrgChange").mockResolvedValue(change({ sessionId: "other" }));
    await show();
    expect(host.textContent).toContain("belongs to another chat");
    expect(button("Approve")).toBeUndefined();

    act(() => root.unmount());
    root = createRoot(host);
    vi.spyOn(bridgeApi, "getOrgChange").mockRejectedValue(new Error("This request is no longer available. Ask the agent again."));
    await show();
    expect(host.querySelector("[data-org-change]")?.getAttribute("data-org-change")).toBe("gone");

    act(() => root.unmount());
    root = createRoot(host);
    vi.spyOn(bridgeApi, "getOrgChange").mockResolvedValue(change());
    await show({ sessionId: "session-1", readOnly: true });
    expect(button("Approve")).toBeUndefined();
  });

  it("shows why a change failed, uses a single expired message, renders empty metadata as a dash, and hides actions without a sessionId", async () => {
    vi.spyOn(bridgeApi, "getOrgChange").mockResolvedValue(change({
      status: "failed",
      error: "Bridge Cloud says this person may not make that change.",
      rows: [{ label: "Comment", before: "", after: "Approved for Q1" }],
    }));
    await show();
    expect(host.textContent).toContain("Bridge could not make the change. Bridge Cloud says this person may not make that change.");
    const cells = [...host.querySelectorAll("tbody td")].map(cell => cell.textContent);
    expect(cells).toEqual(["Comment", "-", "Approved for Q1"]);

    act(() => root.unmount());
    root = createRoot(host);
    vi.spyOn(bridgeApi, "getOrgChange").mockResolvedValue(change({ status: "expired", error: "The chat that asked for this has ended. Nothing was sent." }));
    await show();
    expect(host.querySelector("[data-org-change-outcome]")?.textContent).toBe("The chat that asked for this has ended. Nothing was sent.");

    act(() => root.unmount());
    root = createRoot(host);
    vi.spyOn(bridgeApi, "getOrgChange").mockResolvedValue(change());
    await show({});
    expect(button("Approve")).toBeUndefined();
    expect(button("Decline")).toBeUndefined();
  });

  it("ignores stale decide responses after approvalId changes and marks gone when refresh fails", async () => {
    const otherId = "ochg_fedcba9876543210fedcba9876543210";
    let resolveDecide!: (value: OrgChange) => void;
    const pendingDecide = new Promise<OrgChange>(resolve => { resolveDecide = resolve; });
    const getSpy = vi.spyOn(bridgeApi, "getOrgChange")
      .mockResolvedValueOnce(change())
      .mockResolvedValueOnce(change({ id: otherId, title: "Second change" }));
    vi.spyOn(bridgeApi, "decideOrgChange").mockReturnValueOnce(pendingDecide);

    await show();
    await act(async () => { button("Approve")?.click(); });
    await act(async () => root.render(<OrgChangeCard approvalId={otherId} sessionId="session-1"/>));
    expect(host.textContent).toContain("Second change");

    await act(async () => {
      resolveDecide(change({ status: "approved" }));
      await pendingDecide;
    });
    expect(host.textContent).toContain("Second change");
    expect(host.querySelector("[data-org-change]")?.getAttribute("data-org-change")).toBe("pending");

    getSpy.mockReset();
    getSpy
      .mockResolvedValueOnce(change())
      .mockRejectedValueOnce(new Error("This request is no longer available. Ask the agent again."));
    vi.spyOn(bridgeApi, "decideOrgChange").mockRejectedValueOnce(new Error("This request is no longer available."));
    act(() => root.unmount());
    root = createRoot(host);
    await show();
    await act(async () => { button("Approve")?.click(); });
    expect(host.querySelector("[data-org-change]")?.getAttribute("data-org-change")).toBe("gone");
  });
});
