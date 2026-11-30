import { describe, expect, it } from "vitest";
import type { ConversationItem } from "./conversation";
import { describeFailure } from "./errors";
import { failedTurn } from "./failedTurn";
import { firstVendorUrl, foldRepeatedFailures, readProviderFailure, vendorUrl } from "./providerFailure";
import type { ProviderFailure } from "./types";

const OPENAI_CYBER = "This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request. To get authorized for security work, join the Trusted Access for Cyber program: https://chatgpt.com/cyber";
const CLAUDE_CYBER = "API Error: Sonnet 5's safeguards flagged this message. Our intentionally broad safeguards allow us to deliver more capabilities faster, but can sometimes flag legitimate cybersecurity work.";

const cyber: ProviderFailure = { category: "safety_block", reason: "cyber", code: "cyberPolicy", vendor: "openai", retryable: false, learnMoreUrl: "https://chatgpt.com/cyber", source: "typed" };

let sequence = 0;
const item = (type: ConversationItem["type"], text: string, extra: Partial<ConversationItem> = {}): ConversationItem => {
  sequence += 1;
  return { key: `k${sequence}`, type, eventId: sequence, text, data: {}, sequence, turn: 1, status: type === "error" ? "failed" : "completed", ...extra };
};

describe("readProviderFailure", () => {
  it("reads the class from a live row and from a stored row", () => {
    expect(readProviderFailure({ failure: cyber })?.category).toBe("safety_block");
    expect(readProviderFailure({ data: { failure: cyber } })?.reason).toBe("cyber");
  });

  it("treats anything without the generated shape as absent", () => {
    expect(readProviderFailure({})).toBeNull();
    expect(readProviderFailure({ failure: { ...cyber, category: "spicy" } })).toBeNull();
    expect(readProviderFailure({ failure: { ...cyber, retryable: "no" } })).toBeNull();
    expect(readProviderFailure({ failure: "safety_block" })).toBeNull();
  });

  it("checks the link again before it becomes a button", () => {
    expect(readProviderFailure({ failure: { ...cyber, learnMoreUrl: "https://evil.example/cyber" } })?.learnMoreUrl).toBeUndefined();
    expect(readProviderFailure({ failure: { ...cyber, learnMoreUrl: "javascript:alert(1)" } })?.learnMoreUrl).toBeUndefined();
    expect(readProviderFailure({ failure: cyber })?.learnMoreUrl).toBe("https://chatgpt.com/cyber");
    // Only a safety block may keep a learn-more link.
    expect(readProviderFailure({ failure: { category: "usage_limit", retryable: false, source: "typed", learnMoreUrl: "https://chatgpt.com/explore/pro" } })?.learnMoreUrl).toBeUndefined();
  });
});

describe("vendor links", () => {
  it("keeps https links on a vendor host and nothing else", () => {
    expect(vendorUrl("https://support.claude.com/en/articles/1")).toBe("https://support.claude.com/en/articles/1");
    expect(vendorUrl("https://www.anthropic.com/legal/aup")).toBe("https://www.anthropic.com/legal/aup");
    expect(vendorUrl("http://chatgpt.com/cyber")).toBeUndefined();
    expect(vendorUrl("https://chatgpt.com.evil.example/x")).toBeUndefined();
    expect(vendorUrl("https://user:pass@chatgpt.com/x")).toBeUndefined();
    expect(firstVendorUrl(OPENAI_CYBER)).toBe("https://chatgpt.com/cyber");
    expect(firstVendorUrl("see https://evil.example/a then https://openai.com/policies.")).toBe("https://openai.com/policies");
  });
});

describe("describeFailure", () => {
  it("says a safety block is the provider's decision and never offers a retry", () => {
    const described = describeFailure(cyber, OPENAI_CYBER, { provider: "Codex" });
    expect(described.kind).toBe("safety");
    expect(described.tone).toBe("neutral");
    expect(described.retry).toBe(false);
    expect(described.title).toBe("Flagged by OpenAI's cyber safeguards");
    expect(described.message).toContain("Codex stopped this turn because OpenAI's safety system flagged the request as possible cybersecurity risk.");
    expect(described.message).toContain("Bridge did not send it again.");
    expect(described.learnMoreUrl).toBe("https://chatgpt.com/cyber");
    // Even a class that claims to be retryable is not retried.
    expect(describeFailure({ ...cyber, retryable: true }, OPENAI_CYBER).retry).toBe(false);
  });

  it("names each safety reading and keeps the provider's explanation", () => {
    const claude = describeFailure({ category: "safety_block", reason: "cyber", vendor: "anthropic", retryable: false, source: "typed", explanation: "This request triggered cyber-related safeguards." }, CLAUDE_CYBER, { provider: "Claude" });
    expect(claude.title).toBe("Flagged by Anthropic's cyber safeguards");
    expect(claude.explanation).toBe("This request triggered cyber-related safeguards.");
    // A sentence that only carries the link the card already shows is dropped.
    const linked = describeFailure({ category: "safety_block", reason: "cyber", vendor: "anthropic", retryable: false, source: "typed",
      explanation: "This request triggered cyber-related safeguards. To learn about the Cyber Verification Program and apply for access, visit our help center: https://support.claude.com/en/articles/14604842-real-time-cyber-safeguards-on-claude.",
      learnMoreUrl: "https://support.claude.com/en/articles/14604842-real-time-cyber-safeguards-on-claude" }, CLAUDE_CYBER);
    expect(linked.explanation).toBe("This request triggered cyber-related safeguards.");
    // A newline-separated link line does not wipe out the explanation before it.
    const multiline = describeFailure({ category: "safety_block", reason: "cyber", vendor: "anthropic", retryable: false, source: "typed",
      explanation: "This request triggered cyber-related safeguards\nLearn more: https://support.claude.com/en/articles/14604842-real-time-cyber-safeguards-on-claude",
      learnMoreUrl: "https://support.claude.com/en/articles/14604842-real-time-cyber-safeguards-on-claude" }, CLAUDE_CYBER);
    expect(multiline.explanation).toBe("This request triggered cyber-related safeguards");
    // Without a link on the card, the explanation stays whole.
    const unlinked = describeFailure({ category: "safety_block", reason: "misalignment", vendor: "openai", retryable: false, source: "typed",
      explanation: "The request asked for credentials outside the task. See https://evil.example/x." }, "x");
    expect(unlinked.explanation).toBe("The request asked for credentials outside the task. See https://evil.example/x.");
    expect(describeFailure({ category: "safety_block", reason: "usage_policy", vendor: "anthropic", retryable: false, source: "typed" }, "x", { provider: "Claude" }).title).toBe("Declined under Anthropic's usage policy");
    expect(describeFailure({ category: "safety_block", reason: "bio", vendor: "openai", retryable: false, source: "typed" }, "x").title).toBe("Flagged by OpenAI's biosecurity safeguards");
    expect(describeFailure({ category: "safety_block", reason: "misalignment", vendor: "openai", retryable: false, source: "typed" }, "x").title).toBe("Stopped by OpenAI's safety review");
    expect(describeFailure({ category: "safety_block", reason: "content_filter", retryable: false, source: "typed" }, "x", { provider: "OpenCode" }).title).toBe("Blocked by the provider's content filter");
    // A vendor is inferred from the runtime when core did not name one.
    expect(describeFailure({ category: "safety_block", retryable: false, source: "text" }, "x", { provider: "Codex" }).title).toBe("Flagged by OpenAI's safety system");
  });

  it("gives every other class its own card", () => {
    const of = (category: ProviderFailure["category"], reason?: string, text = "x") =>
      describeFailure({ category, reason, retryable: true, source: "typed" }, text, { provider: "Codex" });
    expect(of("harness_denial", "too_many_denials")).toMatchObject({ kind: "denied", tone: "neutral", retry: true, title: "Codex stopped after repeated denials" });
    expect(of("harness_denial", "inference_hook").title).toBe("Blocked by a workspace hook");
    expect(of("capacity")).toMatchObject({ kind: "capacity", tone: "wait", title: "Codex is at capacity" });
    expect(of("context_full")).toMatchObject({ kind: "context", tone: "neutral", title: "This chat is too long for the model" });
    expect(of("output_limit")).toMatchObject({ kind: "output", title: "The reply hit its output limit" });
    expect(of("model_unavailable", undefined, "There's an issue with the selected model (fable-5-1). It may not exist or you may not have access to it.").message)
      .toBe("There's an issue with the selected model (fable-5-1). It may not exist or you may not have access to it. Pick another model, then send the message again.");
    expect(of("server_error")).toMatchObject({ kind: "server", tone: "fault", title: "Codex had a server error" });
    expect(of("aborted")).toMatchObject({ kind: "aborted", tone: "neutral", title: "Turn stopped" });
    expect(of("usage_limit", undefined, "You've hit your session limit · resets 6:20pm")).toMatchObject({ kind: "usage-limit", tone: "wait", title: "Codex usage limit reached" });
    expect(of("rate_limit")).toMatchObject({ kind: "rate-limit", tone: "wait" });
    expect(of("connection")).toMatchObject({ kind: "network", tone: "fault" });
    expect(of("unknown", undefined, "Something odd")).toMatchObject({ kind: "generic", title: "Something went wrong" });
    expect(describeFailure({ category: "auth", reason: "account_on_hold", retryable: false, source: "typed" }, "x", { provider: "Claude" }).title).toBe("Claude account is on hold");
    // A link never rides on anything but a safety block.
    expect(describeFailure({ category: "usage_limit", learnMoreUrl: "https://chatgpt.com/x", retryable: false, source: "typed" }, "x").learnMoreUrl).toBeUndefined();
  });
});

describe("foldRepeatedFailures", () => {
  it("draws Codex's error notification and failed turn as one card", () => {
    const ask = item("message", "scan it", { role: "user" });
    const first = item("error", OPENAI_CYBER);
    const second = item("error", OPENAI_CYBER, { title: "Codex turn failed", data: { failure: cyber } });
    const folded = foldRepeatedFailures([ask, first, second]);
    expect(folded.map(row => row.key)).toEqual([ask.key, first.key]);
    // The kept row takes the class its twin carried.
    expect(readProviderFailure(folded[1].data)?.category).toBe("safety_block");
    expect(failedTurn(folded)?.errorKey).toBe(first.key);
  });

  it("does not draw Claude's synthesized API error as a reply", () => {
    const ask = item("message", "scan it", { role: "user" });
    const fake = item("message", CLAUDE_CYBER, { role: "assistant", data: { data: { model: "<synthetic>", stop_reason: "refusal" } } });
    const error = item("error", CLAUDE_CYBER);
    const folded = foldRepeatedFailures([ask, fake, error]);
    expect(folded.map(row => row.key)).toEqual([ask.key, error.key]);
    expect(failedTurn(folded)?.errorKey).toBe(error.key);
  });

  it("keeps real replies, different errors, and anything across a new message", () => {
    const real = item("message", CLAUDE_CYBER, { role: "assistant", data: { model: "claude-sonnet-5" } });
    const error = item("error", CLAUDE_CYBER);
    const other = item("error", "Selected model is at capacity.");
    const ask = item("message", "again", { role: "user" });
    const again = item("error", "Selected model is at capacity.");
    const rows = [real, error, other, ask, again];
    expect(foldRepeatedFailures(rows)).toEqual(rows);
    // A synthetic message with no matching error is a real message.
    const notice = item("message", "/btw isn't available in this environment.", { role: "assistant", data: { model: "<synthetic>" } });
    expect(foldRepeatedFailures([notice])).toEqual([notice]);
  });

  it("keeps the stronger typed class when folding duplicate errors and drops out-of-order synthetics", () => {
    const ask = item("message", "scan it", { role: "user" });
    const weak = item("error", OPENAI_CYBER, { data: { failure: { category: "unknown", retryable: true, source: "text" } } });
    const fake = item("message", OPENAI_CYBER, { role: "assistant", data: { model: "<synthetic>" } });
    const strong = item("error", OPENAI_CYBER, { data: { failure: cyber } });
    const trailingWeak = item("error", OPENAI_CYBER, { data: { failure: { category: "unknown", retryable: true, source: "text" } } });
    const folded = foldRepeatedFailures([ask, weak, fake, strong, trailingWeak]);
    expect(folded.map(row => row.key)).toEqual([ask.key, weak.key]);
    expect(readProviderFailure(folded[1].data)).toMatchObject({ category: "safety_block", source: "typed" });
  });

  it("leaves retrying status rows alone", () => {
    const retrying = item("error", "Reconnecting... 2/5", { status: "retrying" });
    const again = item("error", "Reconnecting... 2/5", { status: "retrying" });
    expect(foldRepeatedFailures([retrying, again])).toHaveLength(2);
  });
});
