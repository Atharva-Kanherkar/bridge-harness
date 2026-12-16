// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MotionGlobalConfig } from "framer-motion";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PullRequestCheck, SessionPullRequest } from "../protocol/generated/protocol";
import type { BackgroundTaskView } from "../backgroundTasks";
import { WorkPane, type WorkFocus } from "./WorkPane";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const check = (name: string, tone: "passed" | "failed" | "running", logUrl = ""): PullRequestCheck => ({
  name, workflow: "CI", logUrl,
  status: tone === "running" ? "inProgress" : "completed",
  conclusion: tone === "passed" ? "success" : tone === "failed" ? "failure" : null,
});
const pr = (number: number, details: PullRequestCheck[], over: Partial<SessionPullRequest> = {}): SessionPullRequest => ({
  number, title: `Title ${number}`, url: `https://github.com/o/r/pull/${number}`, state: "open", isDraft: false, headBranch: `feat/${number}`, headSha: "abc1234def",
  checks: {
    total: details.length, queued: 0, inProgress: details.filter(c => c.status === "inProgress").length,
    passed: details.filter(c => c.conclusion === "success").length, failed: details.filter(c => c.conclusion === "failure").length, skipped: 0, cancelled: 0,
  },
  checkDetails: details, attribution: "toolCompletion", attachedAt: new Date().toISOString(), fetchedAt: new Date().toISOString(), stale: false, error: null, ...over,
});
const running = pr(412, [check("test (rust)", "running"), check("build", "passed")]);
const failing = pr(413, [check("build", "passed"), check("lint", "failed", "https://ci.test/lint")]);
const merged = pr(409, [check("build", "passed")], { state: "merged" });

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  MotionGlobalConfig.skipAnimations = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  MotionGlobalConfig.skipAnimations = false;
  vi.unstubAllGlobals();
});

type Props = Partial<Parameters<typeof WorkPane>[0]>;
const render = (props: Props = {}) => act(() => root.render(<WorkPane
  prs={[]} tasks={[]} refreshing={false} onAttach={async () => undefined} onRetry={() => undefined} {...props}
/>));
const prRows = () => [...host.querySelectorAll<HTMLElement>("[data-work-pr]")];
const taskRows = () => [...host.querySelectorAll<HTMLButtonElement>("[data-work-task] button[aria-expanded]")];
const stopButton = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="Stop ${label}"]`);
const stopAll = () => [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Stop all");
const taskLine = (index: number) => host.querySelectorAll("[data-work-task]")[index].textContent ?? "";
const view = (key: string, over: Partial<BackgroundTaskView> = {}): BackgroundTaskView => ({ key, itemId: `item-${key}`, kind: "running", label: `Task ${key}`, command: "sleep 600", elapsedMs: 1_000, outputTail: [], logFiles: [], ...over });
/** A promise the test settles by hand, for a Stop still in flight. */
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const rowButton = (number: number) => host.querySelector<HTMLButtonElement>(`[data-work-pr="${number}"] > button`)!;

describe("WorkPane", () => {
  it("places the supplied pull request action alongside attach", () => {
    render({ openPullRequest: <span>Open pull request</span> });
    expect(host.querySelector('[aria-label="Pull requests"]')?.textContent).toContain("Open pull request");
    expect(host.querySelector('[aria-label="Pull requests"]')?.textContent).toContain("Attach a pull request");
  });
  it("says nothing is running and still offers attach", () => {
    render();
    expect(host.textContent).toContain("Nothing running");
    expect(host.textContent).toContain("Attach a pull request");
  });

  it("lists PRs worst first, one open at a time", () => {
    render({ prs: [merged, running, failing] });
    expect(prRows().map(row => row.dataset.workPr)).toEqual(["413", "412", "409"]);
    expect(rowButton(413).textContent).toContain("feat/413");
    expect(rowButton(413).textContent).toContain("abc1234");
    act(() => rowButton(413).click());
    expect(rowButton(413).getAttribute("aria-expanded")).toBe("true");
    act(() => rowButton(412).click());
    expect(rowButton(413).getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelectorAll("[data-work-pr-detail]").length).toBe(1);
  });

  it("puts the failed check first and offers the fix", () => {
    const onFix = vi.fn();
    render({ prs: [failing], onFix, onOpenGithub: () => undefined });
    act(() => rowButton(413).click());
    const checks = [...host.querySelectorAll("[data-work-pr-detail] li")].map(li => li.textContent);
    expect(checks[0]).toContain("lint");
    expect(host.querySelector('a[aria-label="Logs for lint"]')!.getAttribute("href")).toBe("https://ci.test/lint");
    const fix = [...host.querySelectorAll("button")].find(button => button.textContent === "Fix the failing check")!;
    act(() => fix.click());
    expect(onFix).toHaveBeenCalledWith(failing);
    expect(host.textContent).toContain("Open in GitHub pane");
  });

  it("offers no fix on a PR that is not failing, and no GitHub pane without a repository", () => {
    render({ prs: [running], onFix: () => undefined });
    act(() => rowButton(412).click());
    expect(host.textContent).not.toContain("Fix the failing check");
    expect(host.textContent).not.toContain("Open in GitHub pane");
  });

  it("opens on the PR the shelf asked for, and again on a repeat request", () => {
    render({ prs: [failing, running], focus: { number: 412, nonce: 1 } });
    expect(rowButton(412).getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(rowButton(412));
    act(() => rowButton(412).click());
    expect(rowButton(412).getAttribute("aria-expanded")).toBe("false");
    render({ prs: [failing, running], focus: { number: 412, nonce: 2 } satisfies WorkFocus });
    expect(rowButton(412).getAttribute("aria-expanded")).toBe("true");
  });

  it("labels a stale PR and retries", () => {
    const onRetry = vi.fn();
    render({ prs: [{ ...running, stale: true, error: "gh: offline" }], onRetry });
    act(() => rowButton(412).click());
    expect(host.textContent).toContain("last state Bridge saw");
    expect(host.textContent).toContain("Check your network connection");
    expect(host.textContent).not.toContain("gh: offline");
    act(() => [...host.querySelectorAll("button")].find(button => button.textContent?.includes("Retry"))!.click());
    expect(onRetry).toHaveBeenCalled();
  });

  it("opens a background task onto its output and command", () => {
    const tasks: BackgroundTaskView[] = [
      { key: "a", kind: "running", label: "Install, build and test", command: "bun install > /tmp/a.log", elapsedMs: 21_000, outputTail: [], logFiles: ["a.log"] },
      { key: "b", kind: "watching", label: "Rust tests", command: "cargo test", elapsedMs: 5_000, outputTail: ["test a ... ok"], logFiles: [] },
    ];
    render({ tasks });
    const rows = taskRows();
    expect(rows.map(row => row.textContent)).toEqual([expect.stringContaining("Install, build and test"), expect.stringContaining("Watching")]);
    act(() => rows[0].click());
    expect(host.querySelector("[data-work-task-output]")!.textContent).toContain("Output goes to a.log");
    act(() => rows[1].click());
    const second = host.querySelectorAll("[data-work-task]")[1].querySelector("[data-work-task-output]")!;
    expect(second.textContent).toContain("test a ... ok");
    expect(second.textContent).toContain("$ cargo test");
    // Output is content under the select-none app shell.
    expect(second.closest(".select-none, .select-text")?.classList.contains("select-text")).toBe(true);
    expect(rows.map(row => row.getAttribute("aria-expanded"))).toEqual(["false", "true"]);
  });

  it("hands focus back on Escape, but not from the attach field", () => {
    const onEscape = vi.fn();
    render({ prs: [running], onEscape });
    act(() => { rowButton(412).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(onEscape).toHaveBeenCalledTimes(1);
    act(() => [...host.querySelectorAll("button")].find(button => button.textContent?.includes("Attach a pull request"))!.click());
    act(() => { host.querySelector("input")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(onEscape).toHaveBeenCalledTimes(1);
  });

  it("stops a task from its own Stop, which never opens the row", async () => {
    const pending = deferred<{ stopped: boolean }>();
    const onStopTask = vi.fn(() => pending.promise);
    render({ tasks: [view("a", { label: "Dev server", detail: "ready in 412 ms" })], onStopTask });
    expect(stopAll()).toBeUndefined();
    const stop = stopButton("Dev server")!;
    expect(stop.closest("[aria-expanded]")).toBeNull();
    act(() => stop.click());
    expect(onStopTask).toHaveBeenCalledWith(expect.objectContaining({ key: "a", itemId: "item-a" }));
    expect(taskRows()[0].getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector("[data-work-task-output]")).toBeNull();
    expect(host.querySelector("[data-work-task]")!.getAttribute("data-stop")).toBe("stopping");
    expect(taskLine(0)).toContain("Stopping");
    expect(taskLine(0)).not.toContain("ready in 412 ms");
    expect(stopButton("Dev server")!.disabled).toBe(true);
    // A second press while the first is in flight sends nothing.
    act(() => stopButton("Dev server")!.click());
    expect(onStopTask).toHaveBeenCalledTimes(1);
    await act(async () => { pending.resolve({ stopped: true }); await pending.promise; });
    // Accepted is not stopped: the row stays until the provider reports the exit.
    expect(taskLine(0)).toContain("Stopping");
    render({ tasks: [], onStopTask });
    expect(host.querySelector("[data-work-task]")).toBeNull();
  });

  it("keeps a refused Stop on the row and offers Stop again", async () => {
    const onStopTask = vi.fn(async () => { throw new Error("This version of Codex cannot stop background processes. Update Codex to stop them from Bridge."); });
    render({ tasks: [view("a")], onStopTask });
    await act(async () => { stopButton("Task a")!.click(); await Promise.resolve(); });
    expect(host.querySelector("[data-work-task]")!.getAttribute("data-stop")).toBe("failed");
    expect(host.querySelector("[data-work-task-stop-error]")!.textContent).toContain("cannot stop background processes");
    expect(stopButton("Task a")!.disabled).toBe(false);
  });

  it("shows the provider's refusal that arrives on the row, and keeps it past later progress", () => {
    const onStopTask = vi.fn(() => new Promise<{ stopped: boolean }>(() => undefined));
    // An older refusal the row already carried does not fail a new Stop.
    const old = { reason: "Task is not running", at: "2026-12-16T10:00:00Z" };
    render({ tasks: [view("a", { stopFailure: old })], onStopTask });
    expect(host.querySelector("[data-work-task-stop-error]")!.textContent).toContain("Task is not running");
    act(() => stopButton("Task a")!.click());
    expect(host.querySelector("[data-work-task]")!.getAttribute("data-stop")).toBe("stopping");
    render({ tasks: [view("a", { stopFailure: old, detail: "still going" })], onStopTask });
    expect(host.querySelector("[data-work-task]")!.getAttribute("data-stop")).toBe("stopping");
    render({ tasks: [view("a", { stopFailure: { reason: "Process is busy", at: "2026-12-16T10:01:00Z" } })], onStopTask });
    expect(host.querySelector("[data-work-task-stop-error]")!.textContent).toContain("Process is busy");
    // A heartbeat that no longer carries the reason does not erase it.
    render({ tasks: [view("a", { detail: "12 passed" })], onStopTask });
    expect(host.querySelector("[data-work-task-stop-error]")!.textContent).toContain("Process is busy");
  });

  it("stops every task with Stop all, one request each, each failure on its own row", async () => {
    const onStopTask = vi.fn(async (task: BackgroundTaskView) => {
      if (task.key === "b") throw new Error("Process is not running");
      return { stopped: true };
    });
    render({ tasks: [view("a"), view("b"), view("c", { kind: "watching" })], onStopTask });
    await act(async () => { stopAll()!.click(); await Promise.resolve(); });
    expect(onStopTask.mock.calls.map(([task]) => task.key)).toEqual(["a", "b", "c"]);
    const states = [...host.querySelectorAll("[data-work-task]")].map(row => row.getAttribute("data-stop"));
    expect(states).toEqual(["stopping", "failed", "stopping"]);
    expect(taskLine(1)).toContain("Process is not running");
    // Only the refused one is offered again.
    await act(async () => { stopAll()!.click(); await Promise.resolve(); });
    expect(onStopTask).toHaveBeenCalledTimes(4);
    expect(onStopTask.mock.calls[3][0].key).toBe("b");
  });

  it("offers no Stop without a way to stop, and none on a task without an item id", () => {
    render({ tasks: [view("a"), view("b")] });
    expect(stopButton("Task a")).toBeNull();
    expect(stopAll()).toBeUndefined();
    render({ tasks: [view("a", { itemId: undefined })], onStopTask: vi.fn() });
    expect(stopButton("Task a")).toBeNull();
  });
});
