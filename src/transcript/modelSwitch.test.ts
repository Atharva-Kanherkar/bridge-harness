import { describe, expect, it } from "vitest";
import { modelSwitchText } from "./modelSwitch";

const toOpus = { previousHarness: "codex", previousModel: "gpt-5.6-luna", harness: "claude", model: "claude-opus-5-6", modelLabel: "Opus 5.6" };
const fresh = (carriedContext: Record<string, unknown>) => ({ ...toOpus, freshProviderSession: true, carriedContext });
const read = (data: Record<string, unknown>, rest: Partial<Parameters<typeof modelSwitchText>[0]> = {}) => modelSwitchText({ data, text: "", ...rest });
const value = (data: Record<string, unknown>, label: string, rest = {}) => read(data, rest).details.find(row => row.label === label)?.value;

describe("the line", () => {
  it("is the same words whichever way the conversation was carried", () => {
    for (const data of [
      { ...toOpus, freshProviderSession: false },
      { ...toOpus, freshProviderSession: false, returnedToThread: true, addedEntries: 2 },
      fresh({ summary: false, recentEntries: 4, storedEntries: 4, complete: true }),
      fresh({ summary: false, recentEntries: 4, storedEntries: 900 }),
    ]) expect(read(data).title).toBe("Switched to Opus 5.6");
  });

  it("adds the app only when the model's name alone says nothing changed", () => {
    expect(read({ previousHarness: "claude", previousModel: "opus", harness: "opencode", model: "opus" }).title).toBe("Switched to Opus on OpenCode");
  });

  it("names an account change, and a default model, for what they are", () => {
    expect(read({ previousHarness: "claude", previousModel: "opus", harness: "claude", model: "opus", carriedThread: true }).title).toBe("Switched account");
    expect(read({ previousHarness: "claude", previousModel: "claude-opus-5-5", harness: "claude", model: "claude-opus-5-5[1m]", modelLabel: "Opus 5.5 (1M)" }).title).toBe("Switched to Opus 5.5 (1M)");
    expect(read({ previousHarness: "claude", previousModel: "opus", harness: "codex", model: null, modelLabel: "Provider default" }).title).toBe("Switched to Codex");
    expect(read({ previousHarness: "codex", previousModel: "gpt-5.6-luna", harness: "codex", model: null }).title).toBe("Switched to the default model");
  });

  it("falls back to the stored title when an entry names no model", () => {
    expect(read({}, { title: "Chat model changed" })).toEqual({ title: "Chat model changed", details: [] });
    expect(read({}).title).toBe("Model changed");
  });
});

describe("what the switch changes for the reader", () => {
  it("is not mentioned when the new model has everything", () => {
    for (const data of [
      { ...toOpus, freshProviderSession: false },
      { ...toOpus, freshProviderSession: false, returnedToThread: true },
      { ...toOpus, freshProviderSession: true },
      fresh({ summary: true, decisions: 2, recentEntries: 4, storedEntries: 4 }),
    ]) expect(read(data).consequence).toBeUndefined();
  });

  it("is one plain sentence when it does not", () => {
    const long = fresh({ summary: false, recentEntries: 159, storedEntries: 883 });
    expect(read(long).consequence).toBe("Only recent messages carried over");
    expect(read(long, { note: { outcome: "failed", text: "stopped (replaced)" } }).consequence).toBe("Only recent messages carried over");
    expect(read(long, { note: { outcome: "saved", text: "We built the store." } }).consequence).toBe("Older messages were summarised");
    expect(read(fresh({ summary: true, recentEntries: 159, storedEntries: 883 })).consequence).toBe("Older messages were summarised");
  });

  it("trusts Bridge over the counts when every message went across but some were shortened", () => {
    const shortened = fresh({ summary: false, recentEntries: 3, storedEntries: 3, complete: false });
    expect(read(shortened).consequence).toBe("Only recent messages carried over");
    expect(value(shortened, "Carried over")).toBe("All 3 messages, long ones shortened");
  });

  it("never puts a count on the line", () => {
    const { title, consequence } = read(fresh({ summary: false, recentEntries: 159, storedEntries: 883 }));
    expect(`${title} ${consequence}`.replace("Opus 5.6", "")).not.toMatch(/\d/);
  });
});

describe("what opens under it", () => {
  it("holds the figures and the note", () => {
    const data = { ...fresh({ summary: false, recentEntries: 159, storedEntries: 883 }), previousWindowTokens: 1_000_000, windowTokens: 200_000 };
    expect(read(data, { note: { outcome: "saved", text: "We built the store." } }).details).toEqual([
      { label: "Previous model", value: "Codex · GPT Luna" },
      { label: "Carried over", value: "The latest 159 of 883 messages" },
      { label: "Context window", value: "1M → 200k" },
      { label: "Summary", value: "We built the store." },
    ]);
  });

  it("says why there is no note only when one was missed", () => {
    const note = { outcome: "failed" as const, text: "the previous model finished without a reply" };
    const long = fresh({ summary: false, recentEntries: 159, storedEntries: 883 });
    expect(value(long, "Summary", { note })).toBe("Not written: the previous model finished without a reply");
    expect(value(long, "Summary", { note: { ...note, text: "" } })).toBe("Not written");
    expect(value(fresh({ summary: false, recentEntries: 4, storedEntries: 4 }), "Summary", { note })).toBeUndefined();
  });

  it("says how the conversation continued when nothing was handed over", () => {
    expect(value({ ...toOpus, freshProviderSession: false }, "Carried over")).toBe("Everything, in the same session");
    expect(value({ ...toOpus, freshProviderSession: false, returnedToThread: true, addedEntries: 1 }, "Carried over")).toBe("Its earlier session, with 1 message since");
    expect(value({ ...toOpus, freshProviderSession: false, returnedToThread: true, addedEntries: 0 }, "Carried over")).toBe("Its earlier session");
  });
});

describe("a provider's own reroute", () => {
  const rerouted = { fromModel: "gpt-5.6-sol", toModel: "gpt-5.6-terra" };
  it("says who moved the turn and why", () => {
    expect(read({ ...rerouted, reason: "highRiskCyberActivity" })).toMatchObject({ title: "Switched to GPT Terra", consequence: "OpenAI flagged possible high-risk cyber activity" });
    expect(read({ ...rerouted, reason: "refusal", category: "bio" }).consequence).toBe("GPT Sol declined the turn (bio safeguards)");
    expect(read({ ...rerouted, reason: "refusal", scope: "local" }).consequence).toBe("GPT Sol declined a subagent's reply");
    expect(read({ ...rerouted, reason: "other" }, { text: "Capacity was full" }).consequence).toBe("Capacity was full");
  });
});
