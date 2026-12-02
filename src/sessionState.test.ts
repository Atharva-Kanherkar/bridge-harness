import { describe, expect, it } from "vitest";
import { addSession, upsertSession } from "./sessionState";
import type { Session } from "./types";

const session = (id: string, status: Session["status"] = "idle"): Session => ({
  id,
  workspaceId: null,
  harness: "claude",
  label: "Chat",
  status,
  startedAt: null,
  endedAt: null,
  contextPercent: null,
  usagePercent: null,
  metricSource: "estimated",
  providerSessionId: null,
  activeTurnId: null,
  model: null,
  account: null,
  effort: null,
  requestedTier: "standard",
  restorationMode: "fresh",
  continuationFidelity: "native",
  title: null,
  kind: "direct",
  cwd: null,
});

describe("upsertSession", () => {
  it("appends a chat the state does not have yet", () => {
    const next = upsertSession({ projects: [], workspaces: [], sessions: [session("a")], events: [] }, session("b", "working"));
    expect(next.sessions.map(item => item.id)).toEqual(["a", "b"]);
    expect(next.sessions[1]?.status).toBe("working");
  });

  it("replaces an existing chat by id", () => {
    const base = { projects: [], workspaces: [], sessions: [session("a", "idle"), session("b", "idle")], events: [] };
    const next = upsertSession(base, session("b", "working"));
    expect(next.sessions[1]?.status).toBe("working");
    expect(next).not.toBe(base);
    expect(base.sessions[1]?.status).toBe("idle");
  });
});

describe("addSession", () => {
  it("adds the created chat to the state the app holds now, keeping chats that arrived meanwhile", () => {
    const current = { projects: [], workspaces: [], sessions: [session("a"), session("arrived")], events: [] };
    expect(addSession(current, session("new")).sessions.map(item => item.id)).toEqual(["a", "arrived", "new"]);
  });

  it("keeps the newer copy when a refresh already delivered the created chat", () => {
    const current = { projects: [], workspaces: [], sessions: [session("new", "working")], events: [] };
    expect(addSession(current, session("new", "idle"))).toBe(current);
  });
});
