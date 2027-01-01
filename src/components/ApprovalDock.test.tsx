// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../api";
import type { AgentArtifactChange, AgentEvent, OrgChange, Session } from "../types";
import { asWireKind } from "../transcript/wire";
import { AgentConversation } from "./AgentConversation";
import { ApprovalSlot } from "./ApprovalDock";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SHARE = "achg_0123456789abcdef0123456789abcdef";
const ORG = "ochg_0123456789abcdef0123456789abcdef";
const session = { id: "s", workspaceId: null, title: "Chat", harness: "claude", status: "ready", kind: "chat" } as unknown as Session;
const sharing = (overrides: Partial<AgentArtifactChange> = {}): AgentArtifactChange => ({
  id: SHARE, sessionId: "s", pageId: "page-1", pageTitle: "Launch plan", artifactId: "art_1", harness: "claude",
  changes: ["Anyone on the internet with the link can view"], status: "pending", error: null,
  createdAt: "2026-12-15T09:00:00Z", expiresAt: "2026-12-15T09:30:00Z", ...overrides,
});
const organization = (overrides: Partial<OrgChange> = {}): OrgChange => ({
  id: ORG, sessionId: "s", orgId: "org_1", orgName: "Acme", tool: "team_create", title: "Create the team Payments", harness: "claude",
  rows: [{ label: "Team", before: "None", after: "Payments" }], status: "pending", error: null,
  createdAt: "2026-12-15T09:00:00Z", expiresAt: "2026-12-15T09:10:00Z", ...overrides,
});
const event = (id: number, kind: string, overrides: Partial<AgentEvent>): AgentEvent => ({
  id, sessionId: "s", sequence: id, protocolVersion: 1, kind: asWireKind(kind), itemId: null, role: null, status: null, title: null, text: null,
  data: {}, providerMeta: {}, createdAt: "2026-12-15T09:00:00Z", ...overrides,
}) as unknown as AgentEvent;
const user = (sequence: number, text: string) => event(sequence, "user.message", { role: "user", status: "completed", text });
const reply = (sequence: number, text: string) => event(sequence, "message.completed", { itemId: `reply-${sequence}`, role: "assistant", status: "completed", text });
const call = (sequence: number, name: string, approvalId: string) => event(sequence, "tool.completed", {
  itemId: `call-${sequence}`, status: "completed", title: name,
  data: { type: "tool_use", id: `call-${sequence}`, name, input: {}, content: JSON.stringify({ status: "needs_approval", approvalId }) },
});
const permission = (sequence: number, status = "pending") => event(sequence, "permission.requested", {
  status, title: "Run this command?", data: { command: "git push", actions: [{ decision: "accept", label: "Allow once" }, { decision: "decline", label: "Decline" }] },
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

function Surface({ events, onResolve, readOnly, slotless }: { events: AgentEvent[]; onResolve: () => void; readOnly?: boolean; slotless?: boolean }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  return <>
    <main><AgentConversation session={session} events={events} onResolve={onResolve} readOnly={readOnly} working={false} approvalSlot={slot}/></main>
    {!slotless && <ApprovalSlot slotRef={setSlot}/>}
  </>;
}
const show = (events: AgentEvent[], props: { onResolve?: () => void; readOnly?: boolean; slotless?: boolean } = {}) =>
  act(async () => root.render(<Surface events={events} onResolve={() => undefined} {...props}/>));
const chat = () => host.querySelector("main")!;
const slot = () => host.querySelector("[data-approval-slot]")!;
const press = (within: Element, label: string) => act(async () => [...within.querySelectorAll("button")].find(node => node.textContent?.includes(label))!.click());
const buttons = (within: Element, label: string) => [...within.querySelectorAll("button")].filter(node => node.textContent?.includes(label)).length;

const PUBLISHED = [user(1, "Publish it"), call(2, "mcp__bridge__notes_publish", SHARE), reply(3, "The page is ready. " + "More words. ".repeat(80))];

describe("approvals at the message box", () => {
  it("puts a sharing request above the message box and leaves one line where the agent asked", async () => {
    vi.spyOn(bridgeApi, "getAgentArtifactChange").mockResolvedValue(sharing());
    await show(PUBLISHED);
    expect(slot().textContent).toContain("Claude asks to share Launch plan");
    expect(slot().textContent).toContain("Anyone on the internet with the link can view");
    expect(slot().textContent).toContain("Approve only if you asked for this");
    expect(buttons(slot(), "Approve")).toBe(1);
    expect(buttons(chat(), "Approve")).toBe(0);
    expect(chat().querySelectorAll("[data-approval-below]")).toHaveLength(1);
  });

  it("approves from there, keeps the result with its link until the next turn, and settles the row in the chat", async () => {
    vi.spyOn(bridgeApi, "getAgentArtifactChange").mockResolvedValue(sharing());
    const decide = vi.spyOn(bridgeApi, "decideAgentArtifactChange").mockResolvedValue(sharing({ status: "approved" }));
    await show(PUBLISHED);
    await press(slot(), "Approve and share");
    expect(decide.mock.calls).toEqual([[SHARE, "approve"]]);
    expect(slot().textContent).toContain("Shared as approved.");
    expect(slot().querySelector("a")?.getAttribute("href")).toBe("bridge://p/page-1");
    expect(buttons(slot(), "Approve")).toBe(0);
    expect(chat().querySelector("[data-agent-sharing]")?.getAttribute("data-agent-sharing")).toBe("approved");

    await show([...PUBLISHED, user(4, "Thanks")]);
    expect(slot().childElementCount).toBe(0);
  });

  it("holds several requests in one card, each answered on its own", async () => {
    vi.spyOn(bridgeApi, "getAgentArtifactChange").mockResolvedValue(sharing());
    vi.spyOn(bridgeApi, "getOrgChange").mockResolvedValue(organization());
    const decideOrg = vi.spyOn(bridgeApi, "decideOrgChange").mockResolvedValue(organization({ status: "declined" }));
    const decideShare = vi.spyOn(bridgeApi, "decideAgentArtifactChange");
    await show([...PUBLISHED, call(4, "mcp__bridge-org__team_create", ORG), reply(5, "Both wait for you.")]);
    expect(slot().querySelectorAll("[data-approval-dock]")).toHaveLength(1);
    expect(slot().textContent).toContain("2 requests need your approval");
    await press(slot().querySelector("[data-org-change]")!, "Decline");
    expect(decideOrg.mock.calls).toEqual([[ORG, "deny"]]);
    expect(decideShare).not.toHaveBeenCalled();
    expect(slot().textContent).toContain("Declined. Nothing was changed.");
    expect(slot().textContent).not.toContain("requests need your approval");
    expect(buttons(slot(), "Approve and share")).toBe(1);
  });

  it("lists what stops the agent first", async () => {
    vi.spyOn(bridgeApi, "getAgentArtifactChange").mockResolvedValue(sharing());
    await show([...PUBLISHED, permission(4)]);
    const text = slot().textContent ?? "";
    expect(text.indexOf("Run this command?")).toBeGreaterThan(-1);
    expect(text.indexOf("Run this command?")).toBeLessThan(text.indexOf("asks to share"));
  });

  it("never brings an already answered request to the message box", async () => {
    vi.spyOn(bridgeApi, "getAgentArtifactChange").mockResolvedValue(sharing({ status: "approved" }));
    await show(PUBLISHED);
    expect(slot().childElementCount).toBe(0);
    expect(chat().querySelector("[data-agent-sharing]")?.getAttribute("data-agent-sharing")).toBe("approved");
  });

  it("offers a permission there with the provider's own choices, and lets go once it is answered", async () => {
    const resolve = vi.fn();
    await show([user(1, "Push it"), permission(2)], { onResolve: resolve });
    expect(slot().textContent).toContain("git push");
    expect(buttons(chat(), "Allow once")).toBe(0);
    await press(slot(), "Allow once");
    expect(resolve).toHaveBeenCalledWith(2, "accept", undefined);
    await show([user(1, "Push it"), permission(2, "accept")]);
    expect(slot().childElementCount).toBe(0);
    expect(chat().querySelector("[data-approval-below]")).toBeNull();
  });

  it("keeps every card in the chat without a slot, and offers nothing in a read-only chat", async () => {
    vi.spyOn(bridgeApi, "getAgentArtifactChange").mockResolvedValue(sharing());
    await show(PUBLISHED, { slotless: true });
    expect(buttons(chat(), "Approve and share")).toBe(1);

    await show(PUBLISHED, { readOnly: true });
    expect(slot().childElementCount).toBe(0);
    expect(buttons(host, "Approve and share")).toBe(0);
  });
});
