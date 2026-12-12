import { expect, it } from "vitest";
import type { AdapterDescriptor } from "../../types";
import { canReviewNow, reviewerLabel, reviewHarnesses } from "./reviewHarnesses";

const adapter = (id: string, label: string, extra: Partial<AdapterDescriptor> = {}) =>
  ({ id, label, available: true, authState: "signed_in", capabilities: ["messages", "reviews"], models: [], ...extra }) as unknown as AdapterDescriptor;

const ADAPTERS = [
  adapter("antigravity-acp", "Google Antigravity"),
  adapter("opencode", "OpenCode"),
  adapter("grok", "Grok Build", { authState: "signed_out" }),
  adapter("cursor", "Cursor", { available: false }),
  adapter("pi", "Pi", { capabilities: ["messages"] }),
  adapter("codex", "Codex", { authState: "unknown" }),
  adapter("claude", "Claude Code"),
  adapter("amp-acp", "Amp"),
];

it("a harness reviews now when it can review, is available and is not signed out", () => {
  expect(ADAPTERS.filter(canReviewNow).map(item => item.id)).toEqual(["antigravity-acp", "opencode", "codex", "claude", "amp-acp"]);
});

it("lists Claude, Codex and OpenCode first, then every other reviewer by label", () => {
  expect(reviewHarnesses(ADAPTERS)).toEqual([
    { id: "claude", label: "Claude", available: true },
    { id: "codex", label: "Codex", available: true },
    { id: "opencode", label: "OpenCode", available: true },
    { id: "amp-acp", label: "Amp", available: true },
    { id: "antigravity-acp", label: "Google Antigravity", available: true },
  ]);
});

it("keeps a stored pick that cannot review now, once, marked unavailable", () => {
  const listed = reviewHarnesses(ADAPTERS, ["grok", "claude", "", "gone-agent", "grok"]);
  expect(listed.filter(item => !item.available), "sorted by label like the rest").toEqual([
    { id: "gone-agent", label: "Gone-agent", available: false },
    { id: "grok", label: "Grok Build", available: false },
  ]);
  expect(listed.filter(item => item.id === "claude")).toHaveLength(1);
});

it("names a reviewer by its adapter label, keeping the short built-in names", () => {
  expect(reviewerLabel("claude", ADAPTERS)).toBe("Claude");
  expect(reviewerLabel("grok", ADAPTERS)).toBe("Grok Build");
  expect(reviewerLabel("antigravity-acp", ADAPTERS)).toBe("Google Antigravity");
  expect(reviewerLabel("opencode")).toBe("OpenCode");
});
