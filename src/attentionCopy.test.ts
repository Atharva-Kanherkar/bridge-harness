import { describe, expect, it } from "vitest";
import { attentionCopy, attentionToastKey } from "./attentionCopy";
import type { AttentionItem, Session } from "./types";

function session(overrides: Partial<Session> = {}): Session {
  return {
    continuationFidelity: "native",
    harness: "claude",
    id: "s1",
    kind: "chat",
    label: "Label chat",
    metricSource: "provider",
    restorationMode: "fresh",
    status: "ready",
    title: "Auth tokens",
    ...overrides,
  };
}

function row(kind: AttentionItem["kind"]): Pick<AttentionItem, "kind" | "title" | "body"> {
  return { kind, title: "Core headline", body: "New chat · Claude core body" };
}

describe("attentionCopy", () => {
  it("describes a request with the chat's live name and harness", () => {
    expect(attentionCopy(row("needsYou"), session())).toEqual({
      headline: "Bridge needs you",
      detail: "Auth tokens · Claude is waiting for your input",
      tone: "needs-you",
    });
  });

  it("keeps what an agent's question asks, so the banner is not a generic ping", () => {
    expect(attentionCopy({ kind: "needsYou", title: "Claude has a question", body: "Auth tokens: Which database?" }, session())).toEqual({
      headline: "Claude has a question",
      detail: "Auth tokens: Which database?",
      tone: "needs-you",
    });
  });

  it("keeps what a cloud chat needs, under the chat's live name", () => {
    for (const need of ["needs the key MAIL_KEY", "needs 2 keys and the website example.com", "needs you to sign in", "cannot be followed until you sign in to Bridge"]) {
      expect(attentionCopy({ kind: "needsYou", title: "Bridge needs you", body: `Old name · Claude ${need}` }, session()).detail).toBe(`Auth tokens · Claude ${need}`);
    }
  });

  it("describes a finished turn", () => {
    expect(attentionCopy(row("finished"), session())).toEqual({
      headline: "Turn completed",
      detail: "Auth tokens · Claude finished its turn",
      tone: "completed",
    });
  });

  it("keeps core's count of the agents still running after a turn", () => {
    const body = "Old name · Claude finished its turn. 2 agents are still working";
    expect(attentionCopy({ kind: "finished", title: "Turn completed", body }, session()).detail)
      .toBe("Auth tokens · Claude finished its turn. 2 agents are still working");
  });

  it("describes a failed turn", () => {
    expect(attentionCopy(row("failed"), session())).toEqual({
      headline: "Turn failed",
      detail: "Auth tokens · Claude ended this turn with an error",
      tone: "failed",
    });
  });

  it("falls back to the label and humanizes the harness", () => {
    expect(attentionCopy(row("needsYou"), session({ title: "", harness: "codex" })).detail).toBe("Label chat · Codex is waiting for your input");
  });

  it("uses the row's own copy when the chat is not known here", () => {
    expect(attentionCopy(row("failed"))).toEqual({ headline: "Core headline", detail: "New chat · Claude core body", tone: "failed" });
    expect(attentionCopy({ kind: "finished", title: "Turn completed", body: null }).detail).toBe("");
  });
});

describe("escalation copy", () => {
  it("keeps core's count even when the chat is known", () => {
    const item = { kind: "escalation" as const, title: "A result is waiting", body: "Ship it · Codex stopped before it read 2 updates" };
    expect(attentionCopy(item, session())).toEqual({ headline: "A result is waiting", detail: "Ship it · Codex stopped before it read 2 updates", tone: "needs-you" });
    expect(attentionCopy(item)).toEqual(attentionCopy(item, session()));
  });
});

describe("attentionToastKey", () => {
  it("keys by ledger sequence", () => {
    expect(attentionToastKey({ sequence: 42 })).toBe("attention:42");
  });

  it("uses a post's own words, and its tone follows the severity", () => {
    const post = { kind: "posted" as const, title: "Postgres or SQLite?", body: "Both work; pick one.", severity: "actionable" as const };
    expect(attentionCopy(post)).toEqual({ headline: "Postgres or SQLite?", detail: "Both work; pick one.", tone: "needs-you" });
    expect(attentionCopy({ ...post, body: null, severity: "informational" }).tone).toBe("completed");
  });
});
