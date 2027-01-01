// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bridgeApi } from "../../api";
import type { AdapterDescriptor } from "../../types";
import { ReviewSettings } from "./ReviewSettings";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); });

const adapter = (id: string, label: string, extra: Partial<AdapterDescriptor> = {}) =>
  ({ id, label, available: true, authState: "signed_in", capabilities: ["messages", "reviews"], models: [], ...extra }) as unknown as AdapterDescriptor;
const codex = adapter("codex", "Codex", { models: [{ id: "gpt-5-codex", label: "GPT-5 Codex" }] as AdapterDescriptor["models"] });
const ADAPTERS = [adapter("claude", "Claude Code"), codex, adapter("opencode", "OpenCode")];
// A registry ACP agent that works, and harnesses that cannot review now.
const antigravity = adapter("antigravity-acp", "Google Antigravity");
const NOT_REVIEWING = [
  adapter("grok", "Grok Build", { authState: "signed_out" }),
  adapter("cursor", "Cursor", { available: false }),
  adapter("pi", "Pi", { capabilities: ["messages"] }),
];

it("loads the stored reviewer settings and shows the default prompt as the placeholder", async () => {
  vi.spyOn(bridgeApi, "reviewerSettings").mockResolvedValue({
    settings: { harnesses: { codex: { model: "gpt-5-codex", effort: "xhigh" } }, systemPrompt: "" },
    defaultSystemPrompt: "Review pull request #{number}.",
  });
  await act(async () => { root.render(<ReviewSettings adapters={ADAPTERS} />); });
  expect(host.querySelector<HTMLButtonElement>('[aria-label="Codex reviewer model"]')?.textContent).toContain("GPT-5 Codex");
  expect(host.querySelector<HTMLButtonElement>('[aria-label="Codex reviewer effort"]')?.textContent).toContain("xhigh");
  const prompt = host.querySelector<HTMLTextAreaElement>('[aria-label="Reviewer instructions"]')!;
  expect(prompt.value).toBe("");
  expect(prompt.placeholder).toBe("Review pull request #{number}.");
  expect(host.querySelector<HTMLButtonElement>('[aria-label="Claude reviewer model"]')?.textContent).toContain("Harness default");
});

it("saves an edited prompt through the save bar and never reports a failed save as saved", async () => {
  vi.spyOn(bridgeApi, "reviewerSettings").mockResolvedValue({ settings: { harnesses: {}, systemPrompt: "" }, defaultSystemPrompt: "default" });
  const save = vi.spyOn(bridgeApi, "saveReviewerSettings")
    .mockRejectedValueOnce(new Error("Could not persist"))
    .mockResolvedValueOnce({ settings: { harnesses: {}, systemPrompt: "Only tests for PR {number}." }, defaultSystemPrompt: "default" });
  await act(async () => { root.render(<ReviewSettings adapters={ADAPTERS} />); });
  const prompt = host.querySelector<HTMLTextAreaElement>('[aria-label="Reviewer instructions"]')!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    setter.call(prompt, "Only tests for PR {number}.");
    prompt.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const submit = async () => act(async () => { [...host.querySelectorAll("button")].find(button => button.textContent === "Save")!.click(); });
  await submit();
  expect(save).toHaveBeenCalledWith({ harnesses: {}, systemPrompt: "Only tests for PR {number}." });
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Could not persist");
  expect(host.textContent).not.toContain("Saved");
  await submit();
  expect(host.querySelector('[role="status"]')?.textContent).toBe("Saved");
  expect([...host.querySelectorAll("button")].some(button => button.textContent === "Save")).toBe(false);
  // Use default clears the text so the default applies again.
  await act(async () => { [...host.querySelectorAll("button")].find(button => button.textContent === "Use default")!.click(); });
  expect(host.querySelector<HTMLTextAreaElement>('[aria-label="Reviewer instructions"]')!.value).toBe("");
});

it("saves a reviewer model on change without the unsaved prompt", async () => {
  vi.spyOn(bridgeApi, "reviewerSettings").mockResolvedValue({ settings: { harnesses: {}, systemPrompt: "stored" }, defaultSystemPrompt: "default" });
  const save = vi.spyOn(bridgeApi, "saveReviewerSettings").mockImplementation(async settings => ({ settings, defaultSystemPrompt: "default" }));
  await act(async () => { root.render(<ReviewSettings adapters={ADAPTERS} />); });
  const prompt = host.querySelector<HTMLTextAreaElement>('[aria-label="Reviewer instructions"]')!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    setter.call(prompt, "half written");
    prompt.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Codex reviewer model"]')!.click());
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(node => node.textContent === "GPT-5 Codex")!;
  await act(async () => { option.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })); option.click(); });
  expect(save).toHaveBeenCalledWith({ harnesses: { codex: { model: "gpt-5-codex", effort: null } }, systemPrompt: "stored" });
  expect(host.textContent).toContain("Saved");
  expect(host.querySelector<HTMLTextAreaElement>('[aria-label="Reviewer instructions"]')!.value).toBe("half written");
});

it("saves every field of the loaded record, not only the two the form edits", async () => {
  // A field this form does not show (one a newer host adds) must survive a save.
  const loaded = { harnesses: {}, systemPrompt: "stored", futureSetting: "keep me" } as ReviewerSettingsWithExtra;
  vi.spyOn(bridgeApi, "reviewerSettings").mockResolvedValue({ settings: loaded, defaultSystemPrompt: "default" });
  const save = vi.spyOn(bridgeApi, "saveReviewerSettings").mockImplementation(async settings => ({ settings, defaultSystemPrompt: "default" }));
  await act(async () => { root.render(<ReviewSettings adapters={ADAPTERS} />); });
  const prompt = host.querySelector<HTMLTextAreaElement>('[aria-label="Reviewer instructions"]')!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    setter.call(prompt, "Only tests.");
    prompt.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { [...host.querySelectorAll("button")].find(button => button.textContent === "Save")!.click(); });
  expect(save).toHaveBeenCalledWith({ harnesses: {}, systemPrompt: "Only tests.", futureSetting: "keep me" });
});

type ReviewerSettingsWithExtra = Parameters<typeof bridgeApi.saveReviewerSettings>[0] & { futureSetting: string };

// --- review job settings (testing/feat-review-pane.md) ------------------------

type JobSettings = Awaited<ReturnType<typeof bridgeApi.getReviewJobSettings>>;
const JOB_DEFAULTS: JobSettings = { defaultHarnesses: [], fallbackHarnesses: [], maxConcurrentReviews: 2, maxReviewWorktrees: 8, postMode: "draft", secondOpinion: false };

function mockJobSettings(initial: JobSettings = JOB_DEFAULTS) {
  vi.spyOn(bridgeApi, "reviewerSettings").mockResolvedValue({ settings: { harnesses: {}, systemPrompt: "" }, defaultSystemPrompt: "default" });
  let stored = { ...initial };
  vi.spyOn(bridgeApi, "getReviewJobSettings").mockImplementation(async () => ({ ...stored }));
  return vi.spyOn(bridgeApi, "saveReviewJobSettings").mockImplementation(async next => { stored = { ...next }; return { ...stored }; });
}

const pick = async (label: string, text: string) => {
  await act(async () => host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click());
  // An earlier select's list can still be mounted: take the newest match.
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].filter(node => node.textContent === text).at(-1)!;
  await act(async () => { option.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })); option.click(); });
};
const pressButton = async (text: string) => act(async () => { [...host.querySelectorAll("button")].find(button => button.textContent === text)!.click(); });

it("round-trips every review job setting", async () => {
  const save = mockJobSettings();
  await act(async () => { root.render(<ReviewSettings adapters={ADAPTERS} />); });
  expect(host.textContent).toContain("Findings wait in the pane");

  await pressButton("Post automatically");
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ postMode: "auto" }));
  expect(host.textContent).toContain("Bridge posts every finding as one comment review");

  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Second opinion"]')!.click());
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ secondOpinion: true }));
  expect(host.querySelector('[aria-label="Second opinion"]')!.getAttribute("aria-checked")).toBe("true");

  await pick("Default reviewer", "Claude");
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ defaultHarnesses: ["claude"] }));
  await pick("Second reviewer", "Codex");
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ defaultHarnesses: ["claude", "codex"] }));

  await pick("First fallback", "OpenCode");
  await pick("Then", "Codex");
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ fallbackHarnesses: ["opencode", "codex"] }));

  const concurrency = host.querySelector<HTMLInputElement>('[aria-label="Reviews at once"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(concurrency, "3");
    concurrency.dispatchEvent(new Event("input", { bubbles: true }));
    concurrency.dispatchEvent(new FocusEvent("blur", { bubbles: true }));
    concurrency.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  });
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ maxConcurrentReviews: 3 }));
});

it("round-trips auto-review, draft skipping and remembering earlier reviews, each saying what it does", async () => {
  const save = mockJobSettings();
  await act(async () => { root.render(<ReviewSettings adapters={ADAPTERS} />); });
  expect(host.textContent).toContain("Reviews start only when you ask from the GitHub pane.");
  const skip = () => host.querySelector<HTMLButtonElement>('[aria-label="Skip draft PRs"]')!;
  expect(skip().disabled, "nothing to skip while auto-review is off").toBe(true);
  expect(skip().getAttribute("aria-checked")).toBe("true");

  await pressButton("My PRs");
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ autoReview: "mine" }));
  expect(host.textContent).toContain("Pull requests you opened are reviewed");
  await pressButton("All PRs");
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ autoReview: "all" }));
  expect(skip().disabled).toBe(false);
  await act(async () => skip().click());
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ skipDraftPrs: false }));
  expect(host.textContent).toContain("Drafts are reviewed like any other pull request.");

  const remember = () => host.querySelector<HTMLButtonElement>('[aria-label="Remember earlier reviews"]')!;
  expect(remember().getAttribute("aria-checked"), "on by default").toBe("true");
  expect(host.textContent).toContain("remembers what was kept, dropped or resolved");
  await act(async () => remember().click());
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ incremental: false }));
  expect(host.textContent).toContain("Every review looks at the whole pull request.");

  await pressButton("Off");
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ autoReview: "off", skipDraftPrs: false, incremental: false }));
});

it("auto-reviews only the repositories you add, and stops for one you remove", async () => {
  const app = { host: "github.com", owner: "acme", name: "app" };
  const api = { host: "ghe.acme.dev", owner: "acme", name: "api" };
  const save = mockJobSettings({ ...JOB_DEFAULTS, autoReview: "all" });
  const list = vi.spyOn(bridgeApi, "listReviewRepositories").mockResolvedValue({ repositories: [api, app] });
  await act(async () => { root.render(<ReviewSettings adapters={ADAPTERS} />); });
  expect(host.textContent).toContain("Every repository you have opened in the GitHub pane");
  expect(list, "nothing to pick from until asked").not.toHaveBeenCalled();

  await pressButton("Only selected");
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ autoReviewSelectedOnly: true, autoReviewRepositories: [] }));
  expect(host.textContent).toContain("no pull request is reviewed on its own");

  await pick("Add a repository", "acme/app");
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ autoReviewRepositories: [app] }));
  expect(await optionsOf("Add a repository"), "a selected one is not offered again").toEqual(["ghe.acme.dev/acme/api"]);
  await pick("Add a repository", "ghe.acme.dev/acme/api");
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ autoReviewRepositories: [app, api] }));
  expect(host.textContent).toContain("Every GitHub repository in your projects is selected.");

  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Remove acme/app"]')!.click());
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ autoReviewRepositories: [api] }));
  await pressButton("All I open");
  expect(save, "the picks are kept for next time").toHaveBeenLastCalledWith(expect.objectContaining({ autoReviewSelectedOnly: false, autoReviewRepositories: [api] }));
});

it("says why the repositories could not be listed and keeps the selected ones", async () => {
  mockJobSettings({ ...JOB_DEFAULTS, autoReview: "mine", autoReviewSelectedOnly: true, autoReviewRepositories: [{ host: "github.com", owner: "acme", name: "app" }] });
  vi.spyOn(bridgeApi, "listReviewRepositories").mockRejectedValue(new Error("Database is busy"));
  await act(async () => { root.render(<ReviewSettings adapters={ADAPTERS} />); });
  expect(host.querySelector('[role="alert"]')!.textContent).toContain("Database is busy");
  expect(host.querySelector('[aria-label="Remove acme/app"]')).not.toBeNull();
});

it("hides findings you keep dropping by default, and says so, until turned off", async () => {
  const save = mockJobSettings();
  await act(async () => { root.render(<ReviewSettings adapters={ADAPTERS} />); });
  const toggle = () => host.querySelector<HTMLButtonElement>('[aria-label="Hide findings you keep dropping"]')!;
  expect(toggle().getAttribute("aria-checked")).toBe("true");
  expect(host.textContent).toContain("critical or security findings are never hidden");
  await act(async () => toggle().click());
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ hideRepeatDrops: false }));
  expect(host.textContent).toContain("Every finding shows in the draft.");
});

it("follows your taste rules by default, and says so, until turned off", async () => {
  const save = mockJobSettings();
  await act(async () => { root.render(<ReviewSettings adapters={ADAPTERS} />); });
  const toggle = () => host.querySelector<HTMLButtonElement>('[aria-label="Follow your taste rules"]')!;
  expect(toggle().getAttribute("aria-checked")).toBe("true");
  expect(host.textContent).toContain("says which shaped a finding");
  await act(async () => toggle().click());
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ followTasteRules: false }));
  expect(host.textContent).toContain("The reviewer works without your taste rules.");
});

it("turning Second opinion off keeps only the first default reviewer", async () => {
  const save = mockJobSettings({ ...JOB_DEFAULTS, secondOpinion: true, defaultHarnesses: ["codex", "claude"] });
  await act(async () => { root.render(<ReviewSettings adapters={ADAPTERS} />); });
  expect(host.querySelector('[aria-label="Second reviewer"]')).not.toBeNull();
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Second opinion"]')!.click());
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ secondOpinion: false, defaultHarnesses: ["codex"] }));
  expect(host.querySelector('[aria-label="Second reviewer"]')).toBeNull();
});

it("a refused job settings save shows the reason and keeps the stored value", async () => {
  const save = mockJobSettings();
  save.mockRejectedValueOnce(new Error("Reviews at once must be between 1 and 4"));
  await act(async () => { root.render(<ReviewSettings adapters={ADAPTERS} />); });
  await pressButton("Post automatically");
  expect(host.querySelector('[role="alert"]')!.textContent).toContain("between 1 and 4");
  expect(host.querySelector('[aria-label="When a review finishes"] [aria-pressed="true"]')!.textContent).toBe("Draft first");
});

it("sends reviews to the chat that wrote the pull request only when turned on, and says how", async () => {
  const save = mockJobSettings();
  await act(async () => { root.render(<ReviewSettings adapters={ADAPTERS} />); });
  const group = host.querySelector<HTMLElement>('[aria-label="Send reviews to the chat that wrote the pull request"]')!;
  expect(group.querySelector('[aria-pressed="true"]')?.textContent, "off unless you turn it on").toBe("Off");
  expect(host.textContent).toContain("Reviews stay here and on GitHub.");
  await act(async () => [...group.querySelectorAll("button")].find(button => button.textContent === "When drafted")!.click());
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ handoff: "drafted" }));
  expect(host.textContent).toContain("Nobody has triaged them yet, and the message says so.");
  expect(host.textContent).toContain("At most three reviews of a pull request go to its chat in a day.");
  await act(async () => [...group.querySelectorAll("button")].find(button => button.textContent === "When posted")!.click());
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ handoff: "posted" }));
  expect(host.textContent).toContain("what you posted (with your edits)");
});

// --- any live harness can review (testing/feat-review-any-harness.md) --------

const rowLabels = () => [...host.querySelectorAll<HTMLButtonElement>('[aria-label$=" reviewer model"]')].map(node => node.getAttribute("aria-label")!.replace(" reviewer model", ""));
const optionsOf = async (label: string) => {
  await act(async () => host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click());
  // An earlier select's list can still be mounted: read the newest one.
  const list = [...document.querySelectorAll<HTMLElement>('[role="listbox"]')].at(-1)!;
  const options = [...list.querySelectorAll<HTMLElement>('[role="option"]')].map(node => node.textContent);
  await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  return options;
};

it("lists every connected harness that can review, ACP agents included, and none that cannot", async () => {
  mockJobSettings();
  await act(async () => { root.render(<ReviewSettings adapters={[antigravity, ...NOT_REVIEWING, ...ADAPTERS]} />); });
  expect(rowLabels(), "built-ins first, then the rest by label").toEqual(["Claude", "Codex", "OpenCode", "Google Antigravity"]);
  const options = await optionsOf("Default reviewer");
  expect(options).toEqual(expect.arrayContaining(["Automatic", "Claude", "Codex", "OpenCode", "Google Antigravity"]));
  for (const missing of ["Grok Build", "Cursor", "Pi"]) expect(options).not.toContain(missing);
});

it("pairs any two harnesses for a second opinion, an ACP agent with Claude", async () => {
  const save = mockJobSettings();
  await act(async () => { root.render(<ReviewSettings adapters={[...ADAPTERS, antigravity]} />); });
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Second opinion"]')!.click());
  await pick("Default reviewer", "Google Antigravity");
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ defaultHarnesses: ["antigravity-acp"] }));
  expect(await optionsOf("Second reviewer"), "the first pick is not offered twice").not.toContain("Google Antigravity");
  await pick("Second reviewer", "Claude");
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ secondOpinion: true, defaultHarnesses: ["antigravity-acp", "claude"] }));
  await pick("First fallback", "Google Antigravity");
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ fallbackHarnesses: ["antigravity-acp"] }));
});

it("keeps a stored pick that cannot review now, marked unavailable, rather than dropping it", async () => {
  mockJobSettings({ ...JOB_DEFAULTS, defaultHarnesses: ["grok"] });
  vi.spyOn(bridgeApi, "reviewerSettings").mockResolvedValue({ settings: { harnesses: { grok: { model: "grok-code", effort: null } }, systemPrompt: "" }, defaultSystemPrompt: "default" });
  await act(async () => { root.render(<ReviewSettings adapters={[...ADAPTERS, ...NOT_REVIEWING]} />); });
  expect(host.querySelector('[aria-label="Default reviewer"]')!.textContent).toContain("Grok Build (unavailable)");
  expect(rowLabels()).toContain("Grok Build");
  expect(rowLabels()).not.toContain("Cursor");
  expect(host.textContent).toContain("Unavailable right now");
});

it("says so when no harness can review", async () => {
  mockJobSettings();
  await act(async () => { root.render(<ReviewSettings adapters={NOT_REVIEWING} />); });
  expect(rowLabels()).toEqual([]);
  expect(host.textContent).toContain("No harness can review right now.");
});
