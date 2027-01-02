// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session, SessionEntry } from "../types";
import type { HandoffCopy } from "../handoff";
import { HandoffNotice, HandoffToast } from "./HandoffNotice";

const copy: HandoffCopy = { sessionId: "s1", harness: "claude", nativeSessionId: "old" };
const session = (providerSessionId: string | null) => ({ id: "s1", harness: "claude", providerSessionId }) as unknown as Session;
const turnEnded = (status: string, sessionId = "s1") => ({ sessionId, kind: "turn.completed", payload: { status } }) as unknown as SessionEntry;

describe("a chat brought over by /bridge", () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
  const show = (provider: string | null, entries: SessionEntry[] = [], from = copy) =>
    act(() => root.render(<HandoffNotice copy={from} session={session(provider)} entries={entries} onDismiss={() => {}} />));

  it("says the old chat can be deleted only after the copy has answered", () => {
    show("old");
    expect(host.textContent).toContain("You can close the old one. Keep it until the first reply here.");
    show("new");
    expect(host.textContent).not.toContain("delete");
    show("new", [turnEnded("completed")]);
    expect(host.textContent).toContain("You can delete the old one in Claude Code if you like.");
  });

  it.each([
    ["a stopped turn", "new", turnEnded("cancelled")],
    ["a failed turn", "new", turnEnded("failed")],
    ["a turn of another chat", "new", turnEnded("completed", "s2")],
    ["a copy that still names the original", "old", turnEnded("completed")],
  ])("does not offer deletion after %s", (_, provider, entry) => {
    show(provider, [entry]);
    expect(host.textContent).not.toContain("delete");
  });

  it("gives the reason when the agent cannot copy its own session", () => {
    show(null, [], { ...copy, reason: "This chat's folder no longer exists." });
    expect(host.textContent).toContain("This chat's folder no longer exists. Bridge starts from the saved history.");
  });

  it("shows progress, then why it failed with a retry", () => {
    const retry = vi.fn();
    const arrival = { harness: "codex" as const, nativeSessionId: "t1" };
    act(() => root.render(<HandoffToast arrival={arrival} onRetry={retry} onDismiss={() => {}} />));
    expect(host.textContent).toContain("Your Codex chat is on its way");
    act(() => root.render(<HandoffToast arrival={{ ...arrival, error: "Bridge couldn't find this Codex chat." }} onRetry={retry} onDismiss={() => {}} />));
    expect(host.textContent).toContain("Bridge couldn't find this Codex chat.");
    act(() => [...host.querySelectorAll("button")].find(button => button.textContent === "Try again")!.click());
    expect(retry).toHaveBeenCalledOnce();
  });
});
