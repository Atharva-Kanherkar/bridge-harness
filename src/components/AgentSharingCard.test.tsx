// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../api";
import type { AgentArtifactChange } from "../types";
import { AgentSharingCard } from "./AgentSharingCard";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ID = "achg_0123456789abcdef0123456789abcdef";
const change = (overrides: Partial<AgentArtifactChange> = {}): AgentArtifactChange => ({
  id: ID, sessionId: "session-1", pageId: "page-1", pageTitle: "Q3 plan", artifactId: "art_1", harness: "codex",
  changes: ["Team Eng can edit", "Anyone on the internet with the link can view"], status: "pending", error: null,
  createdAt: "2026-12-15T09:00:00Z", expiresAt: "2026-12-15T09:30:00Z", ...overrides,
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
  await act(async () => root.render(<AgentSharingCard approvalId={ID} {...props}/>));
}
const button = (label: string) => [...host.querySelectorAll("button")].find(node => node.textContent?.includes(label));

describe("AgentSharingCard", () => {
  it("lists what Bridge stored, in words, under the harness's name", async () => {
    vi.spyOn(bridgeApi, "getAgentArtifactChange").mockResolvedValue(change());
    await show();
    expect(host.querySelector("[data-agent-sharing]")?.getAttribute("data-agent-sharing")).toBe("pending");
    expect(host.textContent).toContain("Codex asks to share Q3 plan");
    expect(host.textContent).toContain("Team Eng can edit");
    expect(host.textContent).toContain("Anyone on the internet with the link can view");
  });

  it("approves once and shows what happened", async () => {
    vi.spyOn(bridgeApi, "getAgentArtifactChange").mockResolvedValue(change());
    const decide = vi.spyOn(bridgeApi, "decideAgentArtifactChange").mockResolvedValue(change({ status: "approved" }));
    await show();
    await act(async () => button("Approve")?.click());
    expect(decide).toHaveBeenCalledWith(ID, "approve");
    expect(host.textContent).toContain("Shared as approved.");
    expect(button("Approve")).toBeUndefined();
  });

  it("declines, and says sharing moved when Bridge sent nothing", async () => {
    vi.spyOn(bridgeApi, "getAgentArtifactChange").mockResolvedValue(change());
    const decide = vi.spyOn(bridgeApi, "decideAgentArtifactChange").mockResolvedValue(change({ status: "declined" }));
    await show();
    await act(async () => button("Decline")?.click());
    expect(decide).toHaveBeenCalledWith(ID, "deny");
    expect(host.textContent).toContain("Nothing was shared");

    act(() => root.unmount());
    root = createRoot(host);
    vi.spyOn(bridgeApi, "getAgentArtifactChange").mockResolvedValue(change({ status: "moved" }));
    await show();
    expect(host.textContent).toContain("Sharing changed since the agent asked");
  });

  it("never offers a decision for another chat's change, a gone change, or a read-only view", async () => {
    vi.spyOn(bridgeApi, "getAgentArtifactChange").mockResolvedValue(change({ sessionId: "other" }));
    await show();
    expect(host.textContent).toContain("belongs to another chat");
    expect(button("Approve")).toBeUndefined();

    act(() => root.unmount());
    root = createRoot(host);
    vi.spyOn(bridgeApi, "getAgentArtifactChange").mockRejectedValue(new Error("This request is no longer available. Ask the agent again."));
    await show();
    expect(host.querySelector("[data-agent-sharing]")?.getAttribute("data-agent-sharing")).toBe("gone");

    act(() => root.unmount());
    root = createRoot(host);
    vi.spyOn(bridgeApi, "getAgentArtifactChange").mockResolvedValue(change());
    await show({ sessionId: "session-1", readOnly: true });
    expect(button("Approve")).toBeUndefined();
  });

  it("refreshes settled status when deciding fails because the request expired", async () => {
    const get = vi.spyOn(bridgeApi, "getAgentArtifactChange")
      .mockResolvedValueOnce(change())
      .mockResolvedValueOnce(change({ status: "expired" }));
    vi.spyOn(bridgeApi, "decideAgentArtifactChange").mockRejectedValue(new Error("This request was already expired."));
    await show();
    await act(async () => button("Approve")?.click());
    expect(get).toHaveBeenCalledTimes(2);
    expect(host.querySelector("[data-agent-sharing]")?.getAttribute("data-agent-sharing")).toBe("expired");
    expect(button("Approve")).toBeUndefined();
  });
});
