// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompletionSummary, SessionChangesResult, Workspace, WorkspaceChangesResult, WorkspaceFileChange } from "../types";
import { CHANGES_POLL_MS, ChangesPanel, STATS_REFRESH_DEBOUNCE_MS, sameChangeset, sinceLabel } from "./ChangesPanel";
import { bridgeApi } from "../api";

// Contracts: testing/feat-dock-changes.md §1–§4 and
// testing/fix-issue-191-changes-audit.md §Unit Tests.

const workspace = (overrides: Partial<Workspace> = {}): Workspace => ({
  id: "demo-1",
  projectId: "demo-project",
  city: "Kyoto",
  title: "Build session supervisor",
  branch: "bridge/session-supervisor",
  path: "/Users/you/bridge/Kyoto",
  status: "working",
  dirtyFiles: 4,
  additions: 284,
  deletions: 31,
  createdAt: new Date().toISOString(),
  ...overrides,
});

const fileChange = (path: string, overrides: Partial<WorkspaceFileChange> = {}): WorkspaceFileChange => ({
  path,
  previousPath: null,
  changeKind: "modified",
  additions: 1,
  deletions: 0,
  patch: "@@ -1 +1 @@\n-old\n+new\n",
  patchTruncated: false,
  binary: false,
  importance: "low",
  labels: [],
  lowSignal: false,
  ...overrides,
});

const changesResult = (files: WorkspaceFileChange[], overrides: Partial<WorkspaceChangesResult> = {}): WorkspaceChangesResult => ({
  baseCommit: "a1b2c3d4",
  repositoryState: "normal",
  files,
  totalFiles: files.length,
  filesTruncated: false,
  ...overrides,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

let container: HTMLDivElement;
let root: Root;

async function mount(element: React.ReactElement) {
  await act(async () => root.render(element));
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}

const click = async (element: Element) => {
  await act(async () => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
};

const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const scrollRoot = () => container.firstElementChild as HTMLElement;

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("ChangesPanel in the dock", () => {
  it("renders the review with its rank line, totals, and viewed counter", async () => {
    await mount(<ChangesPanel workspace={workspace()} />);
    expect(container.textContent).toContain("CHANGES");
    expect(container.textContent).toContain("4 files changed");
    expect(container.textContent).toContain("+303");
    expect(container.textContent).toContain("0/4 viewed");
  });

  it("fills its host instead of centering a reading column", async () => {
    await mount(<ChangesPanel workspace={workspace()} />);
    expect(scrollRoot().className).not.toContain("mx-auto");
    expect(scrollRoot().className).not.toContain("max-w-3xl");
    expect(scrollRoot().className).toContain("w-full");
  });

  it("states the diff basis: branch, uncommitted vs HEAD, base commit", async () => {
    await mount(<ChangesPanel workspace={workspace()} />);
    expect(container.textContent).toContain("bridge/session-supervisor");
    expect(container.textContent).toContain("uncommitted vs HEAD");
    expect(container.textContent).toContain("a1b2c3d4");
  });

  it("reloads once, in place, after stats drift settles", async () => {
    const spy = vi.spyOn(bridgeApi, "workspaceChanges");
    await mount(<ChangesPanel workspace={workspace()} />);
    expect(spy).toHaveBeenCalledTimes(1);

    const row = button("Mark src-tauri/bridge-core/src/policy.rs as viewed")!;
    await click(row);
    const expander = [...container.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")][0];
    await click(expander);
    expect(expander.getAttribute("aria-expanded")).toBe("true");
    const rootBefore = scrollRoot();
    rootBefore.scrollTop = 120;

    await mount(<ChangesPanel workspace={workspace({ dirtyFiles: 5, additions: 300 })} />);
    expect(spy).toHaveBeenCalledTimes(1);
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, STATS_REFRESH_DEBOUNCE_MS + 40));
    });
    expect(spy).toHaveBeenCalledTimes(2);

    expect(scrollRoot()).toBe(rootBefore);
    expect(scrollRoot().scrollTop).toBe(120);
    expect([...container.querySelectorAll("button[aria-expanded]")][0].getAttribute("aria-expanded")).toBe("true");
    expect(button("Mark src-tauri/bridge-core/src/policy.rs as not viewed")).not.toBeNull();
  });

  it("does not refetch for identical stats", async () => {
    const spy = vi.spyOn(bridgeApi, "workspaceChanges");
    await mount(<ChangesPanel workspace={workspace()} />);
    await mount(<ChangesPanel workspace={workspace()} />);
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, STATS_REFRESH_DEBOUNCE_MS + 40));
    });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("keeps the newest overlapping refresh result", async () => {
    const older = deferred<WorkspaceChangesResult>();
    const newer = deferred<WorkspaceChangesResult>();
    vi.spyOn(bridgeApi, "workspaceChanges")
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(newer.promise);

    await mount(<ChangesPanel workspace={workspace()} />);
    await mount(<ChangesPanel workspace={workspace({ dirtyFiles: 5 })} />);
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, STATS_REFRESH_DEBOUNCE_MS + 40));
    });

    await act(async () => {
      newer.resolve(changesResult([fileChange("newer.ts")]));
      await newer.promise;
    });
    expect(container.textContent).toContain("newer.ts");

    await act(async () => {
      older.resolve(changesResult([fileChange("older.ts")]));
      await older.promise;
    });
    expect(container.textContent).toContain("newer.ts");
    expect(container.textContent).not.toContain("older.ts");
  });

  it("ignores a stale request error after a newer refresh succeeds", async () => {
    const older = deferred<WorkspaceChangesResult>();
    vi.spyOn(bridgeApi, "workspaceChanges")
      .mockReturnValueOnce(older.promise)
      .mockResolvedValueOnce(changesResult([fileChange("current.ts")]));

    await mount(<ChangesPanel workspace={workspace()} />);
    await mount(<ChangesPanel workspace={workspace({ additions: 285 })} />);
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, STATS_REFRESH_DEBOUNCE_MS + 40));
    });
    expect(container.textContent).toContain("current.ts");

    await act(async () => {
      older.reject(new Error("stale failure"));
      await older.promise.catch(() => undefined);
    });
    expect(container.textContent).toContain("current.ts");
    expect(container.textContent).not.toContain("stale failure");
  });

  it("invalidates an old request when the workspace changes", async () => {
    const oldWorkspace = deferred<WorkspaceChangesResult>();
    vi.spyOn(bridgeApi, "workspaceChanges")
      .mockReturnValueOnce(oldWorkspace.promise)
      .mockResolvedValueOnce(changesResult([fileChange("second.ts")]));

    await mount(<ChangesPanel workspace={workspace()} />);
    await mount(<ChangesPanel workspace={workspace({ id: "demo-2", title: "Second" })} />);
    expect(container.textContent).toContain("second.ts");

    await act(async () => {
      oldWorkspace.resolve(changesResult([fileChange("first.ts")]));
      await oldWorkspace.promise;
    });
    expect(container.textContent).toContain("second.ts");
    expect(container.textContent).not.toContain("first.ts");
  });

  it("renders non-Git and unborn repository guidance", async () => {
    vi.spyOn(bridgeApi, "workspaceChanges")
      .mockResolvedValueOnce(changesResult([], { repositoryState: "not_git", baseCommit: null }))
      .mockResolvedValueOnce(changesResult([fileChange("first.txt", { changeKind: "added" })], { repositoryState: "unborn", baseCommit: null }));

    await mount(<ChangesPanel workspace={workspace()} />);
    expect(container.textContent).toContain("No Git repository");
    expect(container.textContent).toContain("Changes needs a Git repository");

    await mount(<ChangesPanel workspace={workspace({ id: "unborn", branch: "main" })} />);
    expect(container.textContent).toContain("before first commit");
    expect(container.textContent).toContain("first.txt");
  });

  it("discloses bounded file lists and truncated patches", async () => {
    vi.spyOn(bridgeApi, "workspaceChanges").mockResolvedValue(changesResult([
      fileChange("large.ts", { patchTruncated: true }),
    ], { totalFiles: 12, filesTruncated: true }));

    await mount(<ChangesPanel workspace={workspace()} />);
    expect(container.textContent).toContain("Showing 1 of 12 changed files");
    expect(container.textContent).toContain("0/1 shown viewed");
    await click(container.querySelector("button[aria-expanded]")!);
    expect(container.textContent).toContain("Patch preview truncated");
    expect(container.textContent).toContain("additional diff content exists");
  });

  it("renders every path label on its file row", async () => {
    vi.spyOn(bridgeApi, "workspaceChanges").mockResolvedValue(changesResult([
      fileChange("src/auth/policy.rs", { importance: "high", labels: ["auth", "rust"] }),
    ]));

    await mount(<ChangesPanel workspace={workspace()} />);
    expect(container.querySelector('[data-tip="Path label: auth"]')?.textContent).toBe("auth");
    expect(container.querySelector('[data-tip="Path label: rust"]')?.textContent).toBe("rust");
  });

  it("renders a rename as one old-to-new row", async () => {
    vi.spyOn(bridgeApi, "workspaceChanges").mockResolvedValue(changesResult([
      fileChange("src/new.ts", { previousPath: "src/old.ts", changeKind: "renamed" }),
    ]));

    await mount(<ChangesPanel workspace={workspace()} />);
    expect(container.querySelectorAll("button[aria-expanded]")).toHaveLength(1);
    expect(container.textContent).toContain("src/old.ts → src/new.ts");
    expect(container.textContent).toContain("renamed");
  });

  it("does not offer Edit for a deleted file", async () => {
    vi.spyOn(bridgeApi, "workspaceChanges").mockResolvedValue(changesResult([
      fileChange("removed.ts", { changeKind: "deleted", additions: 0, deletions: 1 }),
    ]));

    await mount(<ChangesPanel workspace={workspace()} />);
    await click(container.querySelector("button[aria-expanded]")!);
    const modeButtons = [...container.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")]
      .map(item => item.textContent);
    expect(modeButtons).not.toContain("edit");
    expect(container.textContent).toContain("old");
  });

  it("does not offer the Code pane handoff for a deleted file", async () => {
    const onOpenFile = vi.fn();
    vi.spyOn(bridgeApi, "workspaceChanges").mockResolvedValue(changesResult([
      fileChange("removed.ts", { changeKind: "deleted", additions: 0, deletions: 1 }),
    ]));

    await mount(<ChangesPanel workspace={workspace()} onOpenFile={onOpenFile} />);
    expect(button("Open removed.ts in the Code pane")).toBeNull();
  });

  it("keeps importance ordering and reversible low-signal disclosure", async () => {
    await mount(<ChangesPanel workspace={workspace()} />);
    const rows = [...container.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")];
    expect(rows[0].textContent).toContain("src-tauri/bridge-core/src/policy.rs");
    expect(container.textContent).not.toContain("bun.lock");

    const reveal = [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find(item => item.textContent?.includes("low-signal file"))!;
    await click(reveal);
    expect(container.textContent).toContain("bun.lock");
  });

  it("offers a file quote action to its callback", async () => {
    const onQuote = vi.fn();
    await mount(<ChangesPanel workspace={workspace()} onQuote={onQuote} />);
    await click(button("Reference src-tauri/bridge-core/src/policy.rs in the composer")!);
    expect(onQuote).toHaveBeenCalledWith("src-tauri/bridge-core/src/policy.rs");
  });

  it("offers a hunk quote with the range from its own header", async () => {
    const onQuote = vi.fn();
    await mount(<ChangesPanel workspace={workspace()} onQuote={onQuote} />);
    const expander = [...container.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")][0];
    await click(expander);
    const hunkQuote = button("Reference lines 10-30 in the composer")!;
    await click(hunkQuote);
    expect(onQuote).toHaveBeenCalledWith("src-tauri/bridge-core/src/policy.rs", { start: 10, end: 30 });
  });

  it("renders no quote or open affordance without the callbacks", async () => {
    await mount(<ChangesPanel workspace={workspace()} />);
    expect(button("Reference src-tauri/bridge-core/src/policy.rs in the composer")).toBeNull();
    expect(button("Open src-tauri/bridge-core/src/policy.rs in the Code pane")).toBeNull();
  });

  it("hands a file to the Code pane through its callback", async () => {
    const onOpenFile = vi.fn();
    await mount(<ChangesPanel workspace={workspace()} onOpenFile={onOpenFile} />);
    await click(button("Open src-tauri/bridge-core/src/policy.rs in the Code pane")!);
    expect(onOpenFile).toHaveBeenCalledWith("src-tauri/bridge-core/src/policy.rs");
  });

  it("re-reads the changeset on a slow clock while on screen", async () => {
    // An agent rewriting an already-changed line leaves the stats identical,
    // so the drift signal alone never refreshed the diff.
    vi.useFakeTimers();
    const spy = vi.spyOn(bridgeApi, "workspaceChanges").mockResolvedValue(changesResult([fileChange("a.ts")]));
    await act(async () => { root.render(<ChangesPanel workspace={workspace()} visible />); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockResolvedValue(changesResult([fileChange("a.ts", { patch: "@@ -1 +1 @@\n-old\n+newer\n" })]));
    await act(async () => { await vi.advanceTimersByTimeAsync(CHANGES_POLL_MS + 10); });
    expect(spy).toHaveBeenCalledTimes(2);
    await click(container.querySelector("button[aria-expanded]")!);
    expect(container.textContent).toContain("newer");
  });

  it("does not poll while hidden", async () => {
    vi.useFakeTimers();
    const spy = vi.spyOn(bridgeApi, "workspaceChanges").mockResolvedValue(changesResult([fileChange("a.ts")]));
    await act(async () => { root.render(<ChangesPanel workspace={workspace()} />); });
    await act(async () => { await vi.advanceTimersByTimeAsync(CHANGES_POLL_MS * 3); });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("un-marks a viewed file when the agent changes it again", async () => {
    const spy = vi.spyOn(bridgeApi, "workspaceChanges").mockResolvedValue(changesResult([fileChange("a.ts"), fileChange("b.ts")]));
    await mount(<ChangesPanel workspace={workspace()} />);
    await click(button("Mark a.ts as viewed")!);
    await click(button("Mark b.ts as viewed")!);
    expect(container.textContent).toContain("2/2 viewed");

    spy.mockResolvedValue(changesResult([fileChange("a.ts", { patch: "@@ -1 +1 @@\n-old\n+again\n" }), fileChange("b.ts")]));
    await mount(<ChangesPanel workspace={workspace({ additions: 999 })} />);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, STATS_REFRESH_DEBOUNCE_MS + 40)); });
    expect(button("Mark a.ts as viewed")).not.toBeNull();
    expect(button("Mark b.ts as not viewed")).not.toBeNull();
    expect(container.textContent).toContain("1/2 viewed");
  });

  it("says the pane is the whole folder, not this chat's turns", async () => {
    await mount(<ChangesPanel workspace={workspace()} />);
    expect(container.textContent).toContain("Everything uncommitted in this folder");
  });

  it("treats an identical poll result as no change", () => {
    const a = changesResult([fileChange("a.ts", { labels: ["x"] })]);
    expect(sameChangeset(a, changesResult([fileChange("a.ts", { labels: ["x"] })]))).toBe(true);
    expect(sameChangeset(a, changesResult([fileChange("a.ts", { labels: ["y"] })]))).toBe(false);
    expect(sameChangeset(a, changesResult([fileChange("a.ts", { labels: ["x"], patch: "@@ -1 +1 @@\n+z\n" })]))).toBe(false);
    expect(sameChangeset(undefined, a)).toBe(false);
  });

  describe("scoped to the chat", () => {
    const chatResult = (over: Partial<SessionChangesResult> = {}): SessionChangesResult => ({
      available: true,
      unavailableReason: null,
      turns: 3,
      since: new Date(Date.now() - 5 * 60_000).toISOString(),
      additions: 40,
      deletions: 2,
      changes: changesResult([fileChange("src/mine.ts", { additions: 40, deletions: 2 })]),
      ...over,
    });
    const scopeButton = (label: string) => [...container.querySelectorAll<HTMLButtonElement>('[role="group"][aria-label="Which changes"] button')].find(node => node.textContent === label);

    it("opens on what this chat's turns changed, with the folder one click away", async () => {
      vi.spyOn(bridgeApi, "sessionChanges").mockResolvedValue(chatResult());
      vi.spyOn(bridgeApi, "workspaceChanges").mockResolvedValue(changesResult([fileChange("src/mine.ts"), fileChange("other/agent.ts"), fileChange("leftover.md")]));
      await mount(<ChangesPanel workspace={workspace()} sessionId="chat-1" />);

      expect(bridgeApi.sessionChanges).toHaveBeenCalledWith("chat-1", true);
      expect(scopeButton("This chat")!.getAttribute("aria-pressed")).toBe("true");
      expect(container.textContent).toContain("1 file changed");
      expect(container.textContent).toContain("3 turns in this chat");
      expect(container.textContent).toContain("since 5 minutes ago");
      expect(container.textContent).toContain("Only files this chat's turns changed");
      expect(container.textContent).toContain("+40");
      expect(container.textContent).not.toContain("other/agent.ts");

      await click(scopeButton("All uncommitted")!);
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
      expect(scopeButton("All uncommitted")!.getAttribute("aria-pressed")).toBe("true");
      expect(container.textContent).toContain("3 files changed");
      expect(container.textContent).toContain("uncommitted vs HEAD");
      expect(container.textContent).toContain("Everything uncommitted in this folder");
    });

    it("uses the chat's own totals, which cover files past the shown window", async () => {
      vi.spyOn(bridgeApi, "sessionChanges").mockResolvedValue(chatResult({
        additions: 9000,
        deletions: 7,
        changes: changesResult([fileChange("a.ts")], { totalFiles: 250, filesTruncated: true }),
      }));
      await mount(<ChangesPanel workspace={workspace()} sessionId="chat-1" />);
      expect(container.textContent).toContain("+9000");
      expect(container.textContent).toContain("−7");
      expect(container.textContent).toContain("250 files changed");
      expect(container.textContent).not.toContain("in the 1 shown");
    });

    it("says the folder totals cover only the files shown when the list is cut", async () => {
      vi.spyOn(bridgeApi, "workspaceChanges").mockResolvedValue(changesResult([fileChange("a.ts")], { totalFiles: 1787, filesTruncated: true }));
      await mount(<ChangesPanel workspace={workspace()} />);
      expect(container.textContent).toContain("in the 1 shown");
    });

    it("explains a chat with no turns yet and offers the folder", async () => {
      vi.spyOn(bridgeApi, "sessionChanges").mockResolvedValue(chatResult({ available: false, unavailableReason: "no_turns", turns: 0, since: null, changes: null, additions: 0, deletions: 0 }));
      vi.spyOn(bridgeApi, "workspaceChanges").mockResolvedValue(changesResult([fileChange("leftover.md")]));
      await mount(<ChangesPanel workspace={workspace()} sessionId="chat-1" />);
      expect(container.textContent).toContain("No turns recorded yet");

      await click([...container.querySelectorAll("button")].find(node => node.textContent === "Show all uncommitted")!);
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
      expect(container.textContent).toContain("leftover.md");
    });

    it("says when the chat's turns changed nothing", async () => {
      vi.spyOn(bridgeApi, "sessionChanges").mockResolvedValue(chatResult({ additions: 0, deletions: 0, changes: changesResult([]) }));
      await mount(<ChangesPanel workspace={workspace()} sessionId="chat-1" />);
      expect(container.textContent).toContain("No changes from this chat");
    });

    it("re-reads the chat when its own stats drift", async () => {
      const spy = vi.spyOn(bridgeApi, "sessionChanges").mockResolvedValue(chatResult());
      await mount(<ChangesPanel workspace={workspace()} sessionId="chat-1" chatSignal="3:1:40:2" />);
      expect(spy).toHaveBeenCalledTimes(1);
      await mount(<ChangesPanel workspace={workspace()} sessionId="chat-1" chatSignal="3:2:41:2" />);
      await act(async () => { await new Promise(resolve => setTimeout(resolve, STATS_REFRESH_DEBOUNCE_MS + 40)); });
      expect(spy).toHaveBeenCalledTimes(2);
    });

    describe("Verify these changes", () => {
      const verifyButton = () => [...container.querySelectorAll<HTMLButtonElement>("[data-changes-actions] button")].find(node => node.textContent?.includes("Verify these changes"));
      const checksOnly = () => [...container.querySelectorAll<HTMLButtonElement>("button")].find(node => node.textContent === "Run checks only");

      it("sits in the action row under the diff basis and keeps one expander", async () => {
        vi.spyOn(bridgeApi, "sessionChanges").mockResolvedValue(chatResult());
        const onVerify = vi.fn().mockResolvedValue({ kind: "opened", completion: {} });
        await mount(<ChangesPanel workspace={workspace()} sessionId="chat-1" onVerify={onVerify} />);
        const row = container.querySelector("[data-changes-actions]")!;
        expect(row.previousElementSibling!.textContent).toContain("3 turns in this chat");
        expect(container.querySelectorAll("button[aria-expanded]")).toHaveLength(1);
        await click(verifyButton()!);
        expect(onVerify).toHaveBeenCalledWith(false);
        expect(container.querySelector("[data-verify-refusal]")).toBeNull();
      });

      it("is disabled while the request is in flight", async () => {
        vi.spyOn(bridgeApi, "sessionChanges").mockResolvedValue(chatResult());
        const pending = deferred<unknown>();
        const onVerify = vi.fn(() => pending.promise);
        await mount(<ChangesPanel workspace={workspace()} sessionId="chat-1" onVerify={onVerify as never} />);
        await click(verifyButton()!);
        expect(verifyButton()!.disabled).toBe(true);
        await act(async () => pending.resolve({ kind: "opened", completion: {} }));
        expect(verifyButton()!.disabled).toBe(false);
      });

      it("shows a refusal inline and offers checks only when no other family can review", async () => {
        vi.spyOn(bridgeApi, "sessionChanges").mockResolvedValue(chatResult());
        const onVerify = vi.fn()
          .mockResolvedValueOnce({ kind: "refused", reason: "no_eligible_verifier", message: "Review needs an agent from another model family, and none is available. The build and test checks can run alone." })
          .mockResolvedValueOnce({ kind: "opened", completion: {} });
        await mount(<ChangesPanel workspace={workspace()} sessionId="chat-1" onVerify={onVerify} />);
        await click(verifyButton()!);
        expect(container.querySelector("[data-verify-refusal=no_eligible_verifier]")!.textContent).toContain("The build and test checks can run alone.");
        expect(container.querySelectorAll("button[aria-expanded]")).toHaveLength(1);
        await click(checksOnly()!);
        expect(onVerify).toHaveBeenLastCalledWith(true);
        expect(container.querySelector("[data-verify-refusal]")).toBeNull();
      });

      const gate = (over: Partial<CompletionSummary> = {}): CompletionSummary => ({
        attemptId: "gate-1", contractId: "contract-1", verdict: "verifying", markdownCommitted: false, waiverReason: null,
        repository: { head: "abc", dirtyDigest: "d" }, passedRequired: 0, totalRequired: 3, reviewed: false, checks: [], ...over,
      });
      const statusLine = () => container.querySelector("[data-changes-actions] [data-verify-status]");

      it("says what the click opened, with a way to the card", async () => {
        vi.spyOn(bridgeApi, "sessionChanges").mockResolvedValue(chatResult());
        const card = document.createElement("section");
        card.dataset.verificationCard = "gate-2";
        card.tabIndex = -1;
        document.body.append(card);
        await mount(<ChangesPanel workspace={workspace()} sessionId="chat-1" onVerify={vi.fn().mockResolvedValue({ kind: "opened", completion: gate({ attemptId: "gate-2" }) })} />);
        expect(container.textContent).toContain("Checks every commit on this branch and every uncommitted edit against the base branch, whichever view is shown.");
        await click(verifyButton()!);
        expect(statusLine()!.getAttribute("role")).toBe("status");
        expect(statusLine()!.textContent).toContain("Verification started.");
        await click([...statusLine()!.querySelectorAll("button")].find(node => node.textContent === "Show the card")!);
        expect(document.activeElement).toBe(card);
        card.remove();
      });

      it("says the gate was already running when the host returns the one the chat shows", async () => {
        vi.spyOn(bridgeApi, "sessionChanges").mockResolvedValue(chatResult());
        const current = gate({ attemptId: "gate-1", verdict: "verified", reviewed: true });
        await mount(<ChangesPanel workspace={workspace()} sessionId="chat-1" completion={current} onVerify={vi.fn().mockResolvedValue({ kind: "opened", completion: current })} />);
        await click(verifyButton()!);
        expect(statusLine()!.textContent).toContain("These changes were already checked.");
      });

      it("holds the button while the chat's gate is verifying, and says so", async () => {
        vi.spyOn(bridgeApi, "sessionChanges").mockResolvedValue(chatResult());
        const onVerify = vi.fn();
        await mount(<ChangesPanel workspace={workspace()} sessionId="chat-1" completion={gate()} onVerify={onVerify} />);
        expect(verifyButton()!.disabled).toBe(true);
        expect(statusLine()!.textContent).toContain("These changes are being verified.");
        expect(container.querySelectorAll("button[aria-expanded]")).toHaveLength(1);
      });

      it("keeps Verify on the All uncommitted view, saying it checks the whole branch", async () => {
        vi.spyOn(bridgeApi, "sessionChanges").mockResolvedValue(chatResult());
        vi.spyOn(bridgeApi, "workspaceChanges").mockResolvedValue(changesResult([fileChange("src/mine.ts"), fileChange("other/agent.ts")]));
        const onVerify = vi.fn().mockResolvedValue({ kind: "opened", completion: gate() });
        await mount(<ChangesPanel workspace={workspace()} sessionId="chat-1" onVerify={onVerify} />);
        await click([...container.querySelectorAll<HTMLButtonElement>("button")].find(node => node.textContent === "All uncommitted")!);
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
        expect(container.textContent).toContain("2 files changed");
        expect(container.querySelector("[data-changes-actions]")!.textContent).toContain("Checks every commit on this branch and every uncommitted edit against the base branch, whichever view is shown.");
        // One disclosure per file row; Verify adds none.
        expect(container.querySelectorAll("button[aria-expanded]")).toHaveLength(2);
        await click(verifyButton()!);
        expect(onVerify).toHaveBeenCalledWith(false);
      });

      it("offers Verify for commits the base branch lacks on a clean tree", async () => {
        vi.spyOn(bridgeApi, "sessionChanges").mockResolvedValue(chatResult({ additions: 0, deletions: 0, changes: changesResult([]) }));
        vi.spyOn(bridgeApi, "workspaceBaseDivergence").mockResolvedValue({ ahead: 0, behind: 0, baseRef: "origin/feature", defaultBaseAhead: 2, dirty: false, fetchAttempted: false, fetched: false });
        await mount(<ChangesPanel workspace={workspace()} sessionId="chat-1" visible onVerify={vi.fn()} />);
        expect(verifyButton()).toBeDefined();
      });

      it("offers checks only when more than one family changed the checkout", async () => {
        vi.spyOn(bridgeApi, "sessionChanges").mockResolvedValue(chatResult());
        const onVerify = vi.fn()
          .mockResolvedValueOnce({ kind: "refused", reason: "mixed_authors", message: "Claude and Codex have both changed this checkout." })
          .mockResolvedValueOnce({ kind: "opened", completion: gate({ attemptId: "gate-3" }) });
        await mount(<ChangesPanel workspace={workspace()} sessionId="chat-1" onVerify={onVerify} />);
        await click(verifyButton()!);
        expect(container.querySelector("[data-verify-refusal=mixed_authors]")!.textContent).toContain("Claude and Codex");
        await click(checksOnly()!);
        expect(onVerify).toHaveBeenLastCalledWith(true);
        expect(statusLine()!.textContent).toContain("The checks started.");
        expect(statusLine()!.textContent).toContain("more than one model family");
      });

      it("offers nothing to verify without a chat", async () => {
        vi.spyOn(bridgeApi, "workspaceChanges").mockResolvedValue(changesResult([fileChange("a.ts")]));
        await mount(<ChangesPanel workspace={workspace()} onVerify={vi.fn()} />);
        expect(container.querySelector("[data-changes-actions]")).toBeNull();
      });

      it("offers nothing to verify when the chat changed nothing", async () => {
        vi.spyOn(bridgeApi, "sessionChanges").mockResolvedValue(chatResult({ additions: 0, deletions: 0, changes: changesResult([]) }));
        await mount(<ChangesPanel workspace={workspace()} sessionId="chat-1" onVerify={vi.fn()} />);
        expect(container.querySelector("[data-changes-actions]")).toBeNull();
      });

      it("offers nothing to verify without a handler", async () => {
        vi.spyOn(bridgeApi, "sessionChanges").mockResolvedValue(chatResult());
        await mount(<ChangesPanel workspace={workspace()} sessionId="chat-1" />);
        expect(container.querySelector("[data-changes-actions]")).toBeNull();
      });
    });

    it("offers no scope switch without a chat", async () => {
      await mount(<ChangesPanel workspace={workspace()} />);
      expect(container.querySelector('[aria-label="Which changes"]')).toBeNull();
    });

    it("words the baseline age coarsely", () => {
      const now = Date.parse("2026-11-21T12:00:00Z");
      expect(sinceLabel("2026-11-21T11:59:50Z", now)).toBe("just now");
      expect(sinceLabel("2026-11-21T11:59:00Z", now)).toBe("1 minute ago");
      expect(sinceLabel("2026-11-21T09:00:00Z", now)).toBe("3 hours ago");
      expect(sinceLabel("2026-11-15T12:00:00Z", now)).toBe("6 days ago");
      expect(sinceLabel(null, now)).toBe("");
    });
  });
});
