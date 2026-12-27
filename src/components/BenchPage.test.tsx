// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../api";
import { mockBenchResult, mockBenchRun, mockStartBench, resetMockBench } from "../benchMock";
import type { BenchProgress } from "../bench";
import type { BenchEstimate, BenchPhase, BenchRunDetail } from "../protocol/generated/protocol";
import type { AdapterDescriptor } from "../types";
import { chooseMenuItem } from "@/testing/controls";
import { BenchPage } from "./BenchPage";

const adapter = (id: string, label: string, models: [string, string][], over: Partial<AdapterDescriptor> = {}): AdapterDescriptor => ({
  id, label, available: true, authState: "signed_in", version: "1", capabilities: ["messages"], unavailableReason: null,
  models: models.map(([model, name], at) => ({ id: model, label: name, tier: "standard", defaultForTier: at === 0 })), defaultModel: models[0]?.[0] ?? null, ...over,
});
const ADAPTERS = [
  adapter("cursor", "Cursor", [["auto", "Auto"]]),
  adapter("claude", "Claude Code", [["sonnet", "Claude Sonnet"], ["opus", "Claude Opus"], ["haiku", "Claude Haiku"]]),
  adapter("codex", "Codex", [["gpt-5.6-terra", "GPT Terra"]]),
];

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  resetMockBench(5);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  resetMockBench();
  vi.restoreAllMocks();
});

const wait = (ms: number) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
async function until<T>(read: () => T | null | undefined | false, what: string): Promise<T> {
  for (let tries = 0; tries < 200; tries += 1) {
    const found = read();
    if (found) return found;
    await wait(10);
  }
  throw new Error(`never saw ${what}. On screen: ${document.body.textContent?.slice(0, 600)}`);
}
const says = (text: string | RegExp) => until(() => typeof text === "string" ? document.body.textContent?.includes(text) : text.test(document.body.textContent ?? ""), String(text));
const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find(item => (item.getAttribute("aria-label") ?? item.textContent)?.trim() === name);
const press = async (name: string) => { const found = await until(() => { const item = button(name); return item && !item.disabled && item; }, `a "${name}" button`); await act(async () => found.click()); };
const tile = (label: string) => document.querySelector(`[data-tile="${label}"]`)?.textContent ?? "";
const checked = () => [...document.querySelectorAll('[role="checkbox"][aria-checked="true"]')].map(box => box.getAttribute("aria-label"));
const open = async (props: Partial<Parameters<typeof BenchPage>[0]> = {}) => { await act(async () => root.render(<BenchPage adapters={ADAPTERS} {...props} />)); };
const openRun = async (runId: string) => { const row = await until(() => document.querySelector<HTMLElement>(`[data-bench-run="${runId}"] button`), runId); await act(async () => row.click()); await until(() => document.querySelector("[data-bench-task]"), "its chats"); };

describe("setting up a benchmark", () => {
  it("opens on the model and chats asked for, and spends nothing until told to", async () => {
    const start = vi.spyOn(bridgeApi, "startBench");
    const opened = vi.fn();
    await open({ request: { key: 1, harness: "claude", model: "opus", sessionIds: ["session-1", "session-interrupted", "secret-chat"] }, onRequestOpened: opened });
    await says("$2.48");
    expect(checked()).toEqual(["Build the structured session supervisor"]);
    expect(button("Benchmark model: Claude Claude Opus") ?? button("Benchmark model: Claude Code Claude Opus")).toBeTruthy();
    // Picked chats that cannot be used are named with the reason, or counted
    // when core will not name them.
    await says("Nothing shows the change was accepted");
    await says("1 other chat you picked cannot be benchmarked");
    expect(opened).toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    await press("Start benchmark");
    expect(start).toHaveBeenCalledWith({ taskIds: ["task-1"], harness: "claude", model: "opus", effort: null, budgetCents: 400 });
  });

  it.each([["sonnet", "high"], ["haiku", null]])("carries an effort only to a model that has it: %s", async (model, effort) => {
    const start = vi.spyOn(bridgeApi, "startBench");
    const claude = adapter("claude", "Claude Code", [["sonnet", "Claude Sonnet"], ["haiku", "Claude Haiku"]]);
    claude.models[0].supportedEffortLevels = ["low", "high"];
    await open({ adapters: [claude], request: { key: 1, harness: "claude", model, effort: "high", sessionIds: ["session-1"] } });
    await press("Start benchmark");
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ model, effort }));
  });

  it("skips a harness Bridge cannot isolate", async () => {
    await open({ request: { key: 1, harness: "cursor", model: "auto" } });
    await says("$11.56");
    expect(document.body.textContent).not.toContain("Cursor");
    expect(tile("Reviewer")).toContain("GPT Terra");
  });

  it("calls an unknown cost unknown, and says when only tests can grade", async () => {
    vi.spyOn(bridgeApi, "benchEstimate").mockResolvedValue({ tokens: 0, costMicrousd: null, wallMs: 60_000, guessedTasks: 8, judge: null });
    await open({ request: { key: 1 } });
    await says("recorded no usage");
    expect(tile("Estimated cost")).toContain("Unknown");
    expect(tile("Estimated cost")).not.toContain("$0");
    expect(tile("Reviewer")).toContain("Only tests can grade");
    expect(document.querySelector<HTMLInputElement>("#bench-limit")?.value).toBe("5");
  });

  it("never shows a late estimate for an earlier selection", async () => {
    const answers: ((value: BenchEstimate) => void)[] = [];
    vi.spyOn(bridgeApi, "benchEstimate").mockImplementation(() => new Promise(resolve => answers.push(resolve)));
    await open({ request: { key: 1 } });
    await until(() => answers.length === 1, "the first estimate");
    await press("Clear");
    expect(button("Start benchmark")?.disabled).toBe(true);
    expect(tile("Estimated cost")).toContain("–");
    await act(async () => document.querySelector<HTMLElement>('[role="checkbox"][aria-label="Document the worktree lifecycle"]')!.click());
    await until(() => answers.length === 2, "the second estimate");
    const answer = (costMicrousd: number): BenchEstimate => ({ tokens: 10, costMicrousd, wallMs: 1, guessedTasks: 0, judge: null });
    await act(async () => answers[1](answer(2_000_000)));
    await act(async () => answers[0](answer(90_000_000)));
    await says("$2.00");
    expect(document.body.textContent).not.toContain("$90.00");
  });

  it("holds the start until the limit is an amount", async () => {
    await open({ request: { key: 1 } });
    await says("$11.56");
    const limit = document.querySelector<HTMLInputElement>("#bench-limit")!;
    expect(limit.value).toBe("18");
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(limit, "0.5"); limit.dispatchEvent(new Event("input", { bubbles: true })); });
    await says("Enter an amount from $1 to $10,000.");
    expect(button("Start benchmark")?.disabled).toBe(true);
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(limit, "20000"); limit.dispatchEvent(new Event("input", { bubbles: true })); });
    await says("Enter an amount from $1 to $10,000.");
    expect(button("Start benchmark")?.disabled).toBe(true);
  });

  it("looks only in the project it was opened from, until told to look everywhere", async () => {
    const candidates = vi.spyOn(bridgeApi, "benchCandidates");
    await open({ projectName: () => "Atlas", request: { key: 1, workspaceId: "demo-1" } });
    await says("From chats in Atlas.");
    expect(candidates).toHaveBeenLastCalledWith({ workspaceId: "demo-1" });
    expect(document.querySelector('[aria-label="Chats"] li')?.textContent).not.toContain("Atlas");
    await press("All projects");
    await until(() => document.querySelector('[aria-label="Chats"] li')?.textContent?.includes("Atlas"), "the project on each chat");
    expect(candidates).toHaveBeenLastCalledWith({});
    expect(button("All projects")).toBeUndefined();
  });

  it("offers every project when this one has nothing to use", async () => {
    vi.spyOn(bridgeApi, "benchCandidates").mockResolvedValueOnce({ tasks: [], excluded: [] });
    await open({ projectName: () => "Atlas", request: { key: 1, workspaceId: "demo-1" } });
    await says("No finished chats to use in Atlas yet");
    await press("All projects");
    await says("$11.56");
  });

  it("says why when there is nothing to use, when reading fails and when the start is refused", async () => {
    const candidates = vi.spyOn(bridgeApi, "benchCandidates").mockRejectedValueOnce(new Error("The database is locked."));
    await open({ request: { key: 1 } });
    await says("Couldn't read your finished chats");
    candidates.mockResolvedValueOnce({ tasks: [], excluded: [] });
    await press("Try again");
    await says("No finished chats to use yet");

    vi.spyOn(bridgeApi, "startBench").mockRejectedValue(new Error("A benchmark needs at least 5 GB of free disk space."));
    await open({ request: { key: 2 } });
    await press("Start benchmark");
    await says("A benchmark needs at least 5 GB of free disk space.");
    expect(button("Start benchmark")?.disabled).toBe(false);
  });

  it("starts from the keyboard alone", async () => {
    await open({ request: { key: 1 } });
    await says("$11.56");
    const reachable = [...document.querySelectorAll<HTMLElement>('button,input,[role="checkbox"]')].filter(item => item.tabIndex >= 0 && !item.hasAttribute("disabled"));
    for (const name of ["Start benchmark", "Clear"]) expect(reachable).toContain(button(name));
    const box = document.querySelector<HTMLElement>('[role="checkbox"]')!;
    expect(reachable).toContain(box);
    box.focus();
    await act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true })); box.dispatchEvent(new KeyboardEvent("keyup", { key: " ", bubbles: true })); });
    expect(box.getAttribute("aria-checked")).toBe("false");
  });
});

describe("a running benchmark", () => {
  it("keeps one row per chat through every phase and ends on its report", async () => {
    await open({ request: { key: 1, harness: "codex", model: "gpt-5.6-terra", sessionIds: ["session-1", "session-2", "session-bench-3"] } });
    await press("Start benchmark");
    await until(() => document.querySelectorAll("[data-bench-task]").length === 3, "three rows");
    await says("3 of 3 chats finished");
    expect(document.querySelectorAll("[data-bench-task]")).toHaveLength(3);
    expect(tile("Success rate")).toContain("2 of 3 chats");
    expect(button("Stop")).toBeUndefined();
    expect(button("Share")).toBeTruthy();
  });

  it("puts each phase in words", async () => {
    const words: Record<BenchPhase, string> = { queued: "Waiting", preparing: "Making a copy", replaying: "Working", grading: "Grading", done: "Resolved", failed: "No verdict" };
    const detail = mockBenchRun("run-opus");
    const phases = Object.keys(words) as BenchPhase[];
    detail.run.status = "running";
    detail.results = phases.map((phase, at) => ({ ...detail.results[at], phase, verdict: phase === "done" ? "resolved" : phase === "failed" ? "infra_error" : null }));
    vi.spyOn(bridgeApi, "benchRun").mockResolvedValue(detail);
    await open();
    await openRun("run-opus");
    phases.forEach((phase, at) => expect(document.querySelectorAll("[data-bench-task]")[at].textContent, phase).toContain(words[phase]));
  });

  it("reads again on progress, and drops an answer older than the one on screen", async () => {
    const live = mockBenchRun("run-opus"); live.run.status = "running";
    const at = (resolved: number): BenchRunDetail => ({ ...live, run: { ...live.run, report: { ...live.run.report, resolved, unresolved: 0, pending: 8 - resolved } } });
    const answers: ((value: BenchRunDetail) => void)[] = [];
    vi.spyOn(bridgeApi, "benchRun").mockImplementation(() => new Promise(resolve => answers.push(resolve)));
    const hints: ((progress: BenchProgress) => void)[] = [];
    vi.spyOn(bridgeApi, "onBenchProgress").mockImplementation(async handler => { hints.push(handler); return () => undefined; });
    await open();
    const row = await until(() => document.querySelector<HTMLElement>('[data-bench-run="run-opus"] button'), "the run");
    await act(async () => row.click());
    await act(async () => answers[0](at(1)));
    const hint = () => hints.at(-1)!({ runId: "run-opus", phase: "done" });
    // Five hints in a burst are one read.
    for (let count = 0; count < 5; count += 1) hint();
    await until(() => answers.length === 2, "a reread");
    hint();
    await until(() => answers.length === 3, "another");
    await act(async () => answers[2](at(3)));
    await act(async () => answers[1](at(2)));
    expect(tile("Success rate")).toContain("3 of 3 chats");
  });

  it("stops and keeps what was graded", async () => {
    resetMockBench(40);
    const cancel = vi.spyOn(bridgeApi, "cancelBench");
    await open({ request: { key: 1, harness: "codex", model: "gpt-5.6-terra" } });
    await press("Start benchmark");
    await until(() => document.querySelector("[data-bench-task] [data-verdict]"), "a verdict");
    await press("Stop");
    await says("You stopped this run.");
    expect(cancel).toHaveBeenCalledTimes(1);
    await says("Not graded");
  });

  it("says a chat the run never reached was not graded, and stops asking", async () => {
    resetMockBench(40);
    await open({ request: { key: 1, harness: "codex", model: "gpt-5.6-terra" } });
    await press("Start benchmark");
    await until(() => document.querySelector("[data-bench-task] [data-verdict]"), "a verdict");
    await press("Stop");
    await says("You stopped this run.");
    const left = await until(() => [...document.querySelectorAll<HTMLElement>("[data-bench-task]")].find(row => row.textContent?.includes("Not graded")), "a chat that was never started");
    const read = vi.spyOn(bridgeApi, "benchResult");
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await act(async () => left.querySelector("button")!.click());
      await until(() => document.querySelector('[aria-label="Request"]'), "its request");
      await until(() => document.querySelector("[data-phase]")?.textContent === "Not graded", "that it was not graded");
      expect(document.body.textContent).toContain("This chat was not graded.");
      // A read sent before the run was known to be over may still be followed by one more.
      const tick = async () => { await act(async () => { vi.advanceTimersByTime(5_000); }); await wait(5); };
      await tick();
      const reads = read.mock.calls.length;
      for (let ticks = 0; ticks < 4; ticks += 1) await tick();
      expect(read).toHaveBeenCalledTimes(reads);
    } finally { vi.useRealTimers(); }
  });

  it("says a chat still to come is waiting, whatever other runs have finished", async () => {
    resetMockBench(200);
    await open({ request: { key: 1, harness: "codex", model: "gpt-5.6-terra" } });
    await press("Start benchmark");
    const next = await until(() => [...document.querySelectorAll<HTMLElement>("[data-bench-task]")].at(-1), "the last chat");
    await act(async () => next.querySelector("button")!.click());
    await until(() => document.querySelector('[aria-label="Request"]'), "its request");
    expect(document.querySelector("[data-phase]")?.textContent).toBe("Waiting");
    expect(document.body.textContent).toContain("Nothing to show until this chat is graded.");
  });

  it("keeps each chat's evidence on a narrow screen", async () => {
    await open();
    await openRun("run-opus");
    const cell = document.querySelector('[data-bench-task="task-5"] [data-narrow-tier]');
    expect(cell?.textContent).toBe(" · Review");
    expect(cell?.className).toContain("@min-[760px]/main:hidden");
  });

  it("keeps the run on screen when a reread fails", async () => {
    await open();
    await openRun("run-opus");
    vi.spyOn(bridgeApi, "benchRun").mockRejectedValue(new Error("The daemon went away."));
    await act(async () => { await bridgeApi.startBench({ taskIds: ["task-1"], harness: "codex", model: "x", budgetCents: 100 }); });
    await says("The daemon went away.");
    expect(document.querySelectorAll("[data-bench-task]")).toHaveLength(8);
  });
});

describe("what a result rests on", () => {
  it("labels checks alone as weak and never claims proof", async () => {
    await open();
    await openRun("run-opus");
    expect(document.querySelector('[data-evidence="checks"]')?.textContent).toBe("1Project checks aloneWeak evidence");
    await says("They cannot prove it.");
    expect(document.body.textContent).not.toMatch(/\bproved\b|\bverified\b|guarantee/i);
  });

  it("opens to its tiers, both changes, the output and the conversation", async () => {
    const openChat = vi.fn();
    await open({ onOpenChat: openChat });
    await openRun("run-opus");
    await act(async () => document.querySelector<HTMLElement>('[data-bench-task="task-5"] button')!.click());
    await says("1 of 3 accepted test files failed.");
    expect(document.querySelectorAll("[data-tier]")).toHaveLength(3);
    expect(document.querySelector('[aria-label="What you accepted"]')?.textContent).toContain("Drafts belong to the chat");
    expect(document.querySelector('[aria-label="What this model did"]')?.textContent).toContain("The draft is keyed by id");
    // A failed command is open already; its output is the point.
    await says("expected 'hello' but got ''");
    await act(async () => [...document.querySelectorAll<HTMLElement>("button")].find(item => item.textContent?.startsWith("5 entries"))!.click());
    await says("It still loses the draft when the list is empty.");
    await press("Original chat");
    expect(openChat).toHaveBeenCalledWith("session-bench-5");
  });

  it("shows a counterexample as its own verdict, and a pass as none found", async () => {
    const { runId } = mockStartBench({ taskIds: ["task-1", "task-4"], harness: "claude", model: "opus", budgetCents: 5_000 }, true).run;
    await until(() => mockBenchRun(runId).run.status === "completed", "the end");
    await open();
    await openRun(runId);
    expect(document.querySelector('[data-evidence="proof"]')?.textContent).toBe("1No counterexample found");
    expect(document.querySelector('[data-outcome-bar]')?.textContent).toContain("Counterexample found 1");
    expect(document.querySelector('[data-bench-task="task-4"]')?.textContent).not.toContain("No counterexample");
    expect(tile("Success rate")).toContain("1 of 2 chats");
    await act(async () => document.querySelector<HTMLElement>('[data-bench-task="task-4"] button')!.click());
    await says("Passes on the accepted change and fails on the replay");
    expect(document.querySelector('[data-verdict="counterexample"]')?.textContent).toBe("Counterexample found");
    expect([...document.querySelectorAll<HTMLElement>("[data-tier]")].filter(row => row.textContent?.includes("Decided the result")).map(row => row.dataset.tier)).toEqual(["proof"]);
    expect(document.body.textContent).not.toMatch(/\bproved\b|\bverified\b|guarantee/i);
  });

  it("names the commit it started from, the replay that was graded and what decided it", async () => {
    await open();
    await openRun("run-opus");
    await act(async () => document.querySelector<HTMLElement>('[data-bench-task="task-5"] button')!.click());
    const { result } = mockBenchResult("run-opus", "task-5");
    await says(`Started from commit ${result.task.startCommit.slice(0, 10)}.`);
    await says(`Graded at commit ${result.repositoryHead!.slice(0, 10)}, content ${result.dirtyDigest!.slice(0, 10)}.`);
    expect([...document.querySelectorAll<HTMLElement>("[data-tier]")].filter(row => row.textContent?.includes("Decided the result")).map(row => row.dataset.tier)).toEqual(["reference_review"]);
  });

  it("warns when the model looked things up", async () => {
    await open();
    await openRun("run-opus");
    await act(async () => document.querySelector<HTMLElement>('[data-bench-task="task-4"] button')!.click());
    await says("The model looked things up online 2 times");
  });
});

describe("comparing", () => {
  const compare = async () => { await open(); await openRun("run-opus"); await press("Compare"); await until(() => document.querySelector("[data-compared-run]"), "the comparison"); };

  it("charts runs graded alike and refuses the rest with a reason", async () => {
    await compare();
    expect([...document.querySelectorAll<HTMLElement>("[data-compared-run]")].map(row => row.dataset.comparedRun)).toEqual(["run-opus", "run-sonnet"]);
    await says("Over the 7 chats every benchmark here has a verdict for. 1 chat left out.");
    expect(document.querySelector('[data-refused-run="run-haiku"]')?.textContent).toContain("Ran on other chats");
    expect([...document.querySelectorAll('[role="checkbox"]')].some(box => box.getAttribute("aria-label")?.includes("Haiku"))).toBe(false);
    // Bars start at zero on one scale per measure; the number is printed too.
    const bars = [...document.querySelectorAll<HTMLElement>('[data-compared-run="run-opus"] [data-bar]')].map(bar => Math.round(parseFloat(bar.style.width)));
    expect(bars).toEqual([86, 100, 100]);
    expect(document.querySelector('[data-compared-run="run-opus"]')?.textContent).toContain("6 of 7");
  });

  it("reads a benchmark again when asked, and drops the failure with the run that caused it", async () => {
    const read = bridgeApi.benchRun;
    let broken = true;
    vi.spyOn(bridgeApi, "benchRun").mockImplementation(id => broken && id === "run-terra" ? Promise.reject(new Error("The daemon went away.")) : read(id));
    await open();
    await openRun("run-opus");
    await press("Compare");
    await until(() => document.querySelector('[data-compared-run="run-sonnet"]'), "the comparison");
    const terra = () => [...document.querySelectorAll<HTMLElement>('[role="checkbox"]')].find(box => box.getAttribute("aria-label")?.includes("Terra"))!;
    await act(async () => terra().click());
    await says("The daemon went away.");
    // The two left are already read, so no later read is there to clear it.
    await act(async () => terra().click());
    await until(() => document.querySelector('[data-compared-run="run-sonnet"]'), "the first comparison again");
    expect(document.body.textContent).not.toContain("The daemon went away.");
    await act(async () => terra().click());
    await says("The daemon went away.");
    broken = false;
    await press("Try again");
    await until(() => document.querySelector('[data-compared-run="run-terra"]'), "the comparison");
    expect(document.body.textContent).not.toContain("The daemon went away.");
  });

  it("compares tests only across reviewers, and says so", async () => {
    await compare();
    await act(async () => [...document.querySelectorAll<HTMLElement>('[role="checkbox"]')].find(box => box.getAttribute("aria-label")?.startsWith("GPT Terra"))!.click());
    await says("Test results only.");
    await says("Passed the tests");
    expect([...document.querySelectorAll('[data-verdict]')].every(mark => /^Tests (passed|failed)$/.test(mark.textContent ?? ""))).toBe(true);
  });
});

describe("sharing and history", () => {
  it("shares a card with no title, path, code or error", async () => {
    const text = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: text } });
    await open();
    await openRun("run-sonnet");
    await press("Share");
    const card = await until(() => document.querySelector("[data-share-card]"), "the card");
    await press("Copy text");
    for (const said of [card.textContent ?? "", text.mock.calls[0][0]]) {
      expect(said).toContain("5 of 7 resolved");
      expect(said).not.toMatch(/supervisor|sidebar|drafts|src\/|stopped before/i);
    }
  });

  it("runs again on the same chats and model", async () => {
    await open();
    await openRun("run-haiku");
    await chooseMenuItem(document, "More for this benchmark", "Run again");
    await says("New benchmark");
    await until(() => checked().length === 3, "its three chats");
    expect(button("Benchmark model: Claude Claude Haiku") ?? button("Benchmark model: Claude Code Claude Haiku")).toBeTruthy();
  });

  it("has an empty state and a failed one", async () => {
    const list = vi.spyOn(bridgeApi, "listBenchRuns").mockRejectedValueOnce(new Error("No daemon."));
    await open();
    await says("Couldn't read your benchmarks");
    list.mockResolvedValue([]);
    await press("Try again");
    await says("No benchmarks yet");
  });
});
