import { asWireKind } from "./transcript/wire";
import { describe, expect, it } from "vitest";
import { needsProviderSignIn, providerSignInForEvent, signInLabel, signInRetryPayload, signInTarget, usageHarness, userPromptPayload } from "./providerLogin";
import type { ConversationItem } from "./conversation";

describe("provider login recovery", () => {
  it("recovers a live auth error but does not act on conversation text", () => {
    expect(providerSignInForEvent("codex", { kind: asWireKind("error"), text: "authentication required" })).toBe("codex");
    expect(providerSignInForEvent("codex", { kind: asWireKind("message.completed"), text: "authentication required" })).toBeNull();
  });
  it("starts the matching provider login for an expired session", () => {
    for (const provider of ["codex", "claude", "cursor", "opencode"])
      expect(needsProviderSignIn(provider, "Your access token has expired")).toBe(provider);
  });
  it("recovers HTTP authentication and revoked refresh-token errors", () => {
    expect(needsProviderSignIn("opencode", "HTTP 401 Unauthorized")).toBe("opencode");
    expect(needsProviderSignIn("codex", "Your refresh token was already used. Please log out and sign in again.")).toBe("codex");
    expect(needsProviderSignIn("codex", "The refresh token has been revoked")).toBe("codex");
  });
  it("does not offer subscription sign-in for a rejected API key", () => {
    // The user had just swapped a Codex subscription for an API key in a
    // terminal. Offering /login here offers to undo that.
    expect(needsProviderSignIn("codex", "authentication failed: invalid api key")).toBeNull();
    expect(needsProviderSignIn("codex", "OPENAI_API_KEY is not set")).toBeNull();
  });
  it("does not turn policy, network, quota, or unknown-provider errors into login", () => {
    for (const message of ["403 forbidden", "429 rate limit", "connection refused", "write scope rejected"])
      expect(needsProviderSignIn("codex", message)).toBeNull();
    expect(needsProviderSignIn("external", "authentication required")).toBeNull();
  });
  it("offers a registry agent its own sign-in", () => {
    expect(needsProviderSignIn("antigravity-acp", "Google Antigravity is installed but not signed in")).toBe("antigravity-acp");
    expect(needsProviderSignIn("antigravity-acp", "the agent requires authentication: set an API key or log in")).toBe("antigravity-acp");
    expect(providerSignInForEvent("antigravity-acp", { kind: asWireKind("error"), text: "the agent requires authentication: expired" })).toBe("antigravity-acp");
    expect(needsProviderSignIn("grok", "the agent requires authentication: expired")).toBeNull();
    expect(needsProviderSignIn("antigravity-acp", "connection refused")).toBeNull();
  });
  it("signs in to the registry agent behind Antigravity's limits", () => {
    expect(usageHarness("antigravity")).toBe("antigravity-acp");
    expect(usageHarness("codex")).toBe("codex");
  });
});

describe("sign-in target", () => {
  const accounts = [{ harness: "claude" as const, id: "personal", label: "Personal" }];

  it("signs in the account a chat runs on, not the own login", () => {
    // A chat on Claude · Personal hit "OAuth session expired"; signing in the
    // own login left Personal expired and reopened the dialog on every retry.
    const target = signInTarget("claude", { harness: "claude", account: "personal" });
    expect(target).toEqual({ provider: "claude", account: "personal" });
    expect(signInLabel(target!, accounts)).toBe("Claude · Personal");
  });

  it("keeps the own login for a chat without an account", () => {
    for (const account of [undefined, null, "", "  ", "claude"])
      expect(signInTarget("claude", { harness: "claude", account })).toEqual({ provider: "claude" });
    expect(signInTarget("claude")).toEqual({ provider: "claude" });
    expect(signInLabel({ provider: "claude" }, accounts)).toBe("Claude");
  });

  it("opens no CLI sign-in for an account its CLI cannot sign in", () => {
    // OpenCode accounts take a pasted key and Cursor accounts an API key; a
    // CLI login would refresh the own login and loop the same way.
    expect(signInTarget("codex", { harness: "codex", account: "work" })).toEqual({ provider: "codex", account: "work" });
    expect(signInTarget("opencode", { harness: "opencode", account: "go" })).toBeNull();
    expect(signInTarget("cursor", { harness: "cursor", account: "team" })).toBeNull();
    expect(signInTarget("cursor", { harness: "cursor", account: null })).toEqual({ provider: "cursor" });
  });

  it("never signs in the default login for a registry agent's account", () => {
    expect(signInTarget("antigravity-acp", { harness: "antigravity-acp", account: null })).toEqual({ provider: "antigravity-acp" });
    expect(signInTarget("gemini", { harness: "gemini", account: "work" })).toBeNull();
  });

  it("names an account Settings no longer lists by its id", () => {
    expect(signInLabel({ provider: "claude", account: "work" }, accounts)).toBe("Claude · work");
  });
});

describe("sign-in retry payload", () => {
  const image = "data:image/png;base64,AAAA";
  const userTurn = (text: string, attachments: unknown[] = []) =>
    ({ key: text, type: "message", role: "user", text, data: { attachments }, eventId: 1, sequence: 1, turn: 1 }) as ConversationItem;

  it("resends an image-only failed send instead of an older text turn", () => {
    const attachment = { id: "a1", mediaType: "image/png", dataUri: image };
    const payload = signInRetryPayload({ sessionId: "s1", payload: { text: "", attachments: [attachment] } }, "s1", [userTurn("older message")]);
    expect(payload).toEqual({ text: "", attachments: [attachment] });
  });

  it("keeps the images of a failed turn read from the transcript", () => {
    const payload = signInRetryPayload({ sessionId: "s1" }, "s1", [userTurn("first"), userTurn("look at this", [{ mediaType: "image/png", dataUri: image }])]);
    expect(payload?.text).toBe("look at this");
    expect(payload?.attachments).toEqual([expect.objectContaining({ mediaType: "image/png", dataUri: image })]);
  });

  it("turns one user message back into its text and images", () => {
    const payload = userPromptPayload(userTurn("  look again \n", [{ mediaType: "image/png", dataUri: image }, { dataUri: "https://example.com/x.png" }]));
    expect(payload.text).toBe("look again");
    expect(payload.attachments).toEqual([expect.objectContaining({ mediaType: "image/png", dataUri: image })]);
  });

  it("offers nothing in another chat or when there is nothing to resend", () => {
    expect(signInRetryPayload({ sessionId: "s1" }, "s2", [userTurn("hi")])).toBeUndefined();
    expect(signInRetryPayload({ sessionId: "s1" }, "s1", [])).toBeUndefined();
    expect(signInRetryPayload(null, "s1", [userTurn("hi")])).toBeUndefined();
  });
});
