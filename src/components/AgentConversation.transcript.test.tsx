// @vitest-environment jsdom
import { act, cloneElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MotionGlobalConfig } from "framer-motion";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentConversation } from "./AgentConversation";
import { createBackgroundWorkStore, type BackgroundWorkStore } from "../backgroundTasks";
import { useBackgroundTasks } from "./useBackgroundTasks";
import { WorkShelf } from "./WorkShelf";
import { WorkPane } from "./WorkPane";
import { SHOW_THINKING_STORAGE_KEY, writeAutoExpandEditActivity } from "../transcriptSettings";
import { asWireKind } from "../transcript/wire";
import { durableEntriesFrom } from "../transcript/golden";
import type { AgentEvent, Session, SessionEntry } from "../types";

// The three-layer tool card: what a row shows at a glance, what it opens into,
// and what it folds away. Motion is skipped so these are assertions about the
// rendering, not about a frame.

const session: Session = {
  id: "s", workspaceId: "w", harness: "codex", label: "Orchestrator", status: "working",
  startedAt: "now", endedAt: null, contextPercent: null, usagePercent: null,
  metricSource: "reported", model: "gpt-5.6-luna", restorationMode: "fresh",
  continuationFidelity: "native", kind: "orchestrator",
} as Session;

const event = (id: number, kind: string, overrides: Partial<AgentEvent> = {}): AgentEvent => ({
  id, sessionId: "s", sequence: id, protocolVersion: 1, kind: asWireKind(kind), itemId: `i-${id}`,
  role: null, status: "completed", title: null, text: null, data: {}, providerMeta: {},
  createdAt: "now", ...overrides,
});

const forestEntry = (id: string, parentEntryId: string | null, sequence: number, kind: string, payload: Record<string, unknown>): SessionEntry => ({
  id, sessionId: "s", parentEntryId, sequence, semanticSchemaVersion: 2, kind, payload,
  providerEventId: null, contextVisibility: "eligible", tokenEstimate: null, createdAt: "now",
});

const TWO_HUNKS = [
  "@@ -118,3 +118,3 @@ impl Runtime {",
  "-    let state = self.store.lock().session_state(id)?;",
  "+    let state = self.store.lock_scoped(|db| db.session_state(id))?;",
  "@@ -204,2 +204,3 @@ impl Reader {",
  "+        if self.generation != current_generation() { return; }",
].join("\n");

const fileChange = (overrides: Partial<AgentEvent> = {}) => event(1, "file_change.completed", {
  title: "lib.rs",
  data: { path: "src-tauri/src/lib.rs", additions: 24, deletions: 3, patch: TWO_HUNKS },
  ...overrides,
});

let host: HTMLDivElement;
let root: Root;

function mount(events: AgentEvent[]) {
  act(() => {
    root.render(<AgentConversation session={session} events={events} onResolve={() => {}} />);
  });
}

const buttonWith = (text: string) =>
  [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.includes(text));

const activityToggle = () => host.querySelector<HTMLButtonElement>("[data-activity-group] > button")!;
const openActivity = () => act(() => activityToggle().click());
describe("observable background work", () => {
  // Background work no longer draws in the transcript: the chat publishes it,
  // and the composer shelf and the Work pane draw it. Mounting both beside the
  // chat, through a private store, asserts what a person would see.
  let store: BackgroundWorkStore;
  beforeEach(() => { store = createBackgroundWorkStore(); });
  function Work() {
    const { tasks, notice } = useBackgroundTasks("s", store);
    return <>
      <WorkShelf prs={[]} tasks={tasks} notice={notice} onOpen={() => {}} />
      <WorkPane prs={[]} tasks={tasks} refreshing={false} onAttach={async () => undefined} onRetry={() => {}} />
    </>;
  }
  const show = (element: ReactElement) => act(() => root.render(<>{cloneElement(element, { onBackgroundWork: store.publish })}<Work /></>));
  const mount = (events: AgentEvent[]) => show(<AgentConversation session={session} events={events} onResolve={() => {}} />);
  const activity = () => host.querySelector("[data-work-shelf]");
  const panel = () => host.querySelector('[data-work-pane] section[aria-label="In the background"]');
  const taskRows = () => host.querySelectorAll("[data-work-task]");
  const openTask = (index = 0) => act(() => { host.querySelectorAll<HTMLButtonElement>("[data-work-task] button[aria-expanded]")[index]?.click(); });
  const running = (id: string, background = false) => event(1, "tool.started", {
    itemId: id, title: "Rust workspace tests", status: "inProgress",
    data: { type: "backgroundTask", backgroundTask: true, background, command: "cargo test", progress: "Running bridge-core tests" },
  });

  it.each([false, true])("keeps tracked background tests live after the reply (durable=%s)", durable => {
    const events = [running("task:tests", true), event(2, "turn.completed")];
    const entries = durable ? durableEntriesFrom("s", events) : undefined;
    show(<AgentConversation session={{ ...session, status: "ready" }} working={false}
      events={durable ? [] : events} forestEntries={entries} activeLeafId={entries?.at(-1)?.id} onResolve={() => {}} />);
    expect(host.textContent).toContain("Working");
    expect(host.textContent).toContain("Running bridge-core tests");
    expect(host.querySelector("[data-check-list]")?.textContent).toContain("Running");
  });

  it("keeps every running process at the latest reply and removes settled processes", () => {
    const events = [running("one", true), { ...running("two", true), id: 2, sequence: 2, title: "Lint", data: { background: true, command: "bun run lint" } }, event(3, "message.completed", { role: "assistant", text: "I can work while the tests run." })];
    mount(events);
    expect(activity()?.textContent).toContain("2 running");
    expect(activity()?.querySelector("[data-thinking-row]")).toBeNull();
    expect(panel()?.querySelectorAll("li")).toHaveLength(2);
    show(<AgentConversation session={{ ...session, status: "ready" }} working={false} events={[...events, event(4, "tool.completed", { itemId: "one", status: "completed" }), event(5, "tool.completed", { itemId: "two", status: "failed" })]} onResolve={() => {}} />);
    expect(panel()).toBeNull();
    // The shelf names the failure before it goes, and counts the other.
    expect(host.querySelector("[data-shelf-notice]")?.textContent).toBe("LintFailed · +1");
  });

  it("does not revive an abandoned ordinary call when another turn starts", () => {
    mount([
      event(1, "message.completed", { role: "user", text: "First task" }),
      running("old"), event(3, "turn.completed"),
      event(4, "message.completed", { role: "user", text: "Second task" }),
      event(5, "message.delta", { role: "assistant", status: "streaming", text: "New work" }),
    ]);
    expect(taskRows()).toHaveLength(0);
  });

  it("shows explicit watchers without claiming that the model is working", () => {
    show(<AgentConversation session={{ ...session, status: "ready" }} working={false}
      events={[{ ...running("watch", true), data: { background: true, passive: true }, title: "Watch Rust test output" }]}
      onResolve={() => {}} />);
    expect(activity()?.textContent).toContain("Watch Rust test output");
    expect(taskRows()[0].textContent).toContain("Watching");
    expect(host.textContent).not.toContain("Working");
    expect(activity()?.querySelector("[data-thinking-row]")).toBeNull();
  });

  it("hides current activity in history and after runtime stop", () => {
    for (const readOnly of [true, false]) {
      show(<AgentConversation session={{ ...session, status: "stopped" }} working={false} readOnly={readOnly} events={[running("task", true)]} onResolve={() => {}} />);
      expect(taskRows()).toHaveLength(0);
      expect(host.textContent).not.toContain("Working");
    }
  });

  it("lists a silent process outside loaded history and trusts its later removal", () => {
    const taskEntries = durableEntriesFrom("s", [running("outside-window", true)]);
    const reply = forestEntry("last", "unloaded", 2000, "assistant.message", { role: "assistant", text: "Later work is done.", status: "completed" });
    show(<AgentConversation session={{ ...session, status: "ready" }} working={false} events={[]} forestEntries={[reply]} activeLeafId="last" activeProcessEntries={taskEntries} onResolve={() => {}} />);
    expect(panel()?.textContent).toContain("Rust workspace tests");
    show(<AgentConversation session={{ ...session, status: "ready" }} working={false} events={[running("outside-window", true)]} forestEntries={[reply]} activeLeafId="last" activeProcessEntries={[]} onResolve={() => {}} />);
    expect(taskRows()).toHaveLength(0);
  });

  it("lists active processes when loaded history is empty", () => {
    show(<AgentConversation session={{ ...session, status: "ready" }} working={false}
      forestEntries={[]} activeProcessEntries={durableEntriesFrom("s", [running("silent", true)])} onResolve={() => {}} />);
    expect(panel()?.textContent).toContain("Rust workspace tests");
  });

  it.each(["completed", "failed", "stopped", "unknown"])("accepts a live %s outcome before the process snapshot catches up", status => {
    const taskEntries = durableEntriesFrom("s", [running("lagging", true)]);
    const reply = forestEntry("last", "unloaded", 2000, "assistant.message", { role: "assistant", text: "Tests are running.", status: "completed" });
    show(<AgentConversation session={{ ...session, status: "ready" }} working={false}
      forestEntries={[reply]} activeLeafId="last" activeProcessEntries={taskEntries}
      events={[event(2001, "tool.completed", { itemId: "lagging", status, text: "Finished tests", data: { background: false } })]} onResolve={() => {}} />);
    expect(taskRows()).toHaveLength(0);
  });

  it("appends live output and updates heartbeats while the process snapshot lags", () => {
    const task = { ...running("streaming", true), text: "First test passed\n", data: { ...running("streaming", true).data, aggregatedOutput: "First test passed\n" } };
    const taskEntries = durableEntriesFrom("s", [task]);
    const reply = forestEntry("last", "unloaded", 2000, "assistant.message", { role: "assistant", text: "Tests are running.", status: "completed" });
    const props = { session: { ...session, status: "ready" as const }, working: false, forestEntries: [reply], activeLeafId: "last", activeProcessEntries: taskEntries, onResolve: () => {} };
    const output = event(0, "command.output_delta", { sequence: 0, causalAnchor: 2000, itemId: "streaming", status: "inProgress", text: "Second test passed\n", data: {} });
    const heartbeat = (seconds: number) => event(0, "tool.progress", { sequence: 0, causalAnchor: 2000, itemId: "streaming", status: "inProgress", data: { durationMs: seconds * 1000, progress: `Running for ${seconds}s` } });
    show(<AgentConversation {...props} events={[output, heartbeat(7)]} />);
    expect(panel()?.textContent).toContain("Rust workspace tests");
    expect(panel()?.textContent).toContain("Running for 7s");
    openTask();
    expect(panel()?.textContent).toContain("First test passed");
    expect(panel()?.textContent).toContain("Second test passed");
    expect(panel()?.textContent).toContain("cargo test");
    show(<AgentConversation {...props} events={[output, heartbeat(8)]} />);
    expect(panel()?.textContent).toContain("Running for 8s");
  });

  it("does not replace a resumed process with an older live outcome", () => {
    const taskEntries = durableEntriesFrom("s", [{ ...running("resumed", true), id: 100, sequence: 100 }]);
    show(<AgentConversation session={{ ...session, status: "ready" }} working={false}
      forestEntries={[]} activeProcessEntries={taskEntries}
      events={[event(50, "tool.completed", { itemId: "resumed", status: "completed", data: { background: false } })]} onResolve={() => {}} />);
    expect(panel()?.textContent).toContain("Rust workspace tests");
  });

  it("leaves foreground snapshot calls to the transcript", () => {
    const start = { ...running("foreground"), id: 2, sequence: 2 };
    const firstTurn = [event(1, "message.completed", { role: "user", text: "Run tests" }), start];
    const taskEntries = durableEntriesFrom("s", [start]);
    const entries = durableEntriesFrom("s", firstTurn);
    const props = { session, working: true, activeProcessEntries: taskEntries, onResolve: () => {} };
    show(<AgentConversation {...props} forestEntries={entries} activeLeafId={entries.at(-1)?.id} />);
    expect(host.querySelector("[data-check-list]")?.textContent).toContain("Running");
    expect(taskRows()).toHaveLength(0);
    const laterEntries = durableEntriesFrom("s", [...firstTurn, event(3, "message.completed", { role: "user", text: "Next task" })]);
    show(<AgentConversation {...props} forestEntries={laterEntries} activeLeafId={laterEntries.at(-1)?.id} />);
    expect(taskRows()).toHaveLength(0);
  });

  it("updates a running tool when transient heartbeats carry no new output", () => {
    const start = running("heartbeats");
    const progress = (seconds: number) => event(0, "tool.progress", { sequence: 0, itemId: "heartbeats", status: "inProgress", data: { durationMs: seconds * 1000 } });
    mount([start, progress(7)]);
    expect(host.querySelector("[data-check-list]")?.textContent).toContain("7s");
    mount([start, progress(7), progress(8)]);
    expect(host.querySelector("[data-check-list]")?.textContent).toContain("8s");
  });

  it("labels argument composition as preparing rather than executing a process", () => {
    mount([event(1, "command.started", { title: "Bash", status: "inProgress", data: { name: "Bash", input: {}, phase: "preparing" } })]);
    expect(host.querySelector("[data-activity-group]")?.textContent).toContain("Preparing");
    expect(taskRows()).toHaveLength(0);
  });

  it("keeps the agent's own status in the transcript, not in a card", () => {
    const events = [event(1, "message.completed", { role: "user", text: "Hi" })];
    show(<AgentConversation session={session} working events={events} onResolve={() => {}} />);
    expect(taskRows()).toHaveLength(0);
    expect(host.querySelector("[data-conversation-content] [data-thinking-row]")?.textContent).toContain("Thinking");
    show(<AgentConversation session={session} working stopping events={events} onResolve={() => {}} />);
    expect(taskRows()).toHaveLength(0);
    expect(host.querySelectorAll('[role="status"][aria-label="Stopping"]')).toHaveLength(1);
  });

  it("counts a launcher and its tracked process as one command", () => {
    mount([
      event(1, "command.started", { itemId: "launcher", status: "inProgress", data: { command: "cargo test" } }),
      { ...running("task", true), id: 2, sequence: 2, data: { background: true, command: "cargo test", sourceCallId: "launcher" } },
    ]);
    expect(host.querySelector("[data-activity-group]")?.textContent).toContain("Running 1 command");
    expect(host.querySelector("[data-activity-group]")?.textContent).not.toContain("2 commands");
    expect(taskRows()).toHaveLength(1);
  });

  it("names a still-running parallel call when the last call already completed", () => {
    mount([
      event(1, "tool.started", { itemId: "slow", title: "Slow verification", status: "inProgress" }),
      event(2, "tool.completed", { itemId: "fast", title: "Fast lookup", status: "completed" }),
    ]);
    expect(host.textContent).toContain("Running: Slow verification");
    expect(host.textContent).not.toContain("Running: Fast lookup");
  });

  it("does not report a background launch acknowledgement as a passed test", () => {
    mount([event(1, "command.completed", { itemId: "launcher", status: "backgrounded", data: { command: "cargo test" } })]);
    expect(host.querySelector("[data-check-list]")?.textContent).not.toContain("Passed");
  });
});

beforeEach(() => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => store.set(key, value), removeItem: (key: string) => store.delete(key) });
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  MotionGlobalConfig.skipAnimations = true;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  MotionGlobalConfig.skipAnimations = false;
  vi.unstubAllGlobals();
});

describe("anonymous tool starts", () => {
  // Adapter-shaped regression data, not a capture of the original report.
  const start = () => event(1, "tool.started", {
    itemId: "context", title: "", status: "inProgress",
    data: { kind: "other", update: { sessionUpdate: "tool_call", toolCallId: "context", title: "", kind: "other", status: "in_progress" } },
  });

  function mountProjection(events: AgentEvent[], durable: boolean) {
    const entries = durable ? durableEntriesFrom("s", events) : undefined;
    act(() => root.render(<AgentConversation session={session} events={durable ? [] : events} forestEntries={entries} activeLeafId={entries?.at(-1)?.id} onResolve={() => {}} />));
  }

  it.each([false, true])("omits an empty pending call without leaving a tool group (replay=%s)", (durable) => {
    mountProjection([start()], durable);
    expect(host.textContent).not.toContain("Using a tool");
    expect(host.querySelector("[data-activity-group]")).toBeNull();
  });

  it("reveals the same call when a progress update supplies its action", () => {
    const started = start();
    mount([started]);
    expect(host.querySelector("[data-activity-group]")).toBeNull();
    mount([started, event(0, "tool.progress", {
      sequence: 0, itemId: "context", title: "Resolve project context", status: "inProgress",
      data: { sessionUpdate: "tool_call_update", toolCallId: "context", title: "Resolve project context", status: "in_progress" },
    })]);
    expect(host.querySelectorAll("[data-activity-group]")).toHaveLength(1);
    expect(host.textContent).toContain("Running: Resolve project context");
    expect(host.textContent).not.toContain("Using a tool");
  });

  it("does not count an anonymous placeholder alongside a named tool", () => {
    mount([start(), event(2, "tool.started", {
      itemId: "read", title: "project", status: "inProgress", data: { kind: "read" },
    })]);
    expect(host.textContent).toContain("Reading project");
    expect(buttonWith("step")?.textContent).toContain("1 step");
    expect(host.textContent).not.toContain("Using a tool");
  });

  it("reveals anonymous work as soon as actual output arrives", () => {
    mount([start(), event(0, "tool.progress", {
      sequence: 0, itemId: "context", status: "inProgress", text: "Context loaded",
    })]);
    expect(host.querySelectorAll("[data-activity-group]")).toHaveLength(1);
    act(() => buttonWith("step")!.click());
    const output = host.querySelector<HTMLButtonElement>('[aria-label="Expand tool output"]')!;
    expect(output.getAttribute("aria-expanded")).toBe("false");
    act(() => output.click());
    expect(host.querySelector('[aria-label="Collapse tool output"]')!.getAttribute("aria-expanded")).toBe("true");
    expect(host.textContent).toContain("Context loaded");
  });

  it.each([
    ["completed", false], ["completed", true], ["failed", false], ["failed", true],
  ] as const)("retains an anonymous %s result (replay=%s)", (status, durable) => {
    const events = [start(), event(2, "tool.completed", { itemId: "context", status })];
    mountProjection(events, durable);
    expect(host.querySelectorAll("[data-activity-group]")).toHaveLength(1);
    act(() => buttonWith("step")!.click());
    expect(host.textContent).toContain("Used a tool");
  });
});

describe("inline diffs", () => {
  it("starts with the edit collapsed and reveals its first hunk on request", () => {
    mount([fileChange()]);
    expect(activityToggle().getAttribute("aria-expanded")).toBe("false");
    expect(host.textContent).not.toContain("lock_scoped");
    openActivity();
    expect(host.textContent).toContain("lock_scoped");
    expect(host.querySelector(".stx")).not.toBeNull();
  });

  it("opens short edits when enabled and preserves the reader's manual closure", async () => {
    writeAutoExpandEditActivity(true);
    mount([fileChange()]);
    expect(activityToggle().getAttribute("aria-expanded")).toBe("true");
    expect(host.textContent).toContain("lock_scoped");
    await act(async () => { activityToggle().click(); });
    mount([fileChange()]);
    expect(activityToggle().getAttribute("aria-expanded")).toBe("false");
  });

  it("updates a mounted transcript when the preference changes", async () => {
    mount([fileChange()]);
    expect(activityToggle().getAttribute("aria-expanded")).toBe("false");
    await act(async () => { writeAutoExpandEditActivity(true); window.dispatchEvent(new Event("storage")); });
    expect(activityToggle().getAttribute("aria-expanded")).toBe("true");
    await act(async () => { writeAutoExpandEditActivity(false); window.dispatchEvent(new Event("storage")); });
    expect(activityToggle().getAttribute("aria-expanded")).toBe("false");
  });

  it("keeps a long activity group collapsed even when edit expansion is enabled", () => {
    writeAutoExpandEditActivity(true);
    mount([
      event(1, "tool.completed", { title: "Read a.rs", data: { type: "readFile", path: "a.rs" } }),
      event(2, "tool.completed", { title: "Read b.rs", data: { type: "readFile", path: "b.rs" } }),
      event(3, "tool.completed", { title: "Read c.rs", data: { type: "readFile", path: "c.rs" } }),
      fileChange({ id: 4, sequence: 4, itemId: "i-4" }),
    ]);
    expect(activityToggle().getAttribute("aria-expanded")).toBe("false");
  });

  it("folds the remaining hunks behind a bar rather than truncating the patch", () => {
    mount([fileChange()]);
    openActivity();
    expect(host.textContent).not.toContain("current_generation");
    const fold = buttonWith("more hunk");
    expect(fold?.textContent).toMatch(/1 more hunk\b.*expand/);

    act(() => fold!.click());
    expect(host.textContent).toContain("current_generation");
  });

  it("keeps the diffstat and full path discoverable on the summary row", () => {
    mount([fileChange()]);
    openActivity();
    expect(host.textContent).toContain("+24");
    expect(host.textContent).toContain("−3");
    expect(host.querySelector('[data-tip="src-tauri/src/lib.rs"]')?.textContent).toBe("src-tauri/src");
  });

  it("still opens a group whose edit carries no diff only on request", () => {
    mount([event(1, "file_change.completed", { title: "lib.rs", data: { path: "src-tauri/src/lib.rs", additions: 1, deletions: 0 } })]);
    // Nothing to show inline, so the group stays folded the way it always did.
    expect(host.textContent).not.toContain("src-tauri/src/lib.rs");
    expect(buttonWith("Edited 1 file")).toBeDefined();
  });
});

describe("command rows", () => {
  const command = (data: Record<string, unknown>, overrides: Partial<AgentEvent> = {}) =>
    event(1, "command.completed", {
      // A plain shell command: build, test and lint runs draw as check rows.
      title: "bun run migrate",
      data: { type: "commandExecution", command: "bun run migrate", aggregatedOutput: "92 rows\n0 skipped", ...data },
      ...overrides,
    });

  async function openGroup(events: AgentEvent[]) {
    mount(events);
    act(() => buttonWith("Ran 1 command")!.click());
  }

  it("never prints a command's exit code, and flags failed work for the agent", async () => {
    await openGroup([command({ exitCode: 2 })]);
    expect(host.textContent).not.toMatch(/exit \S/);
    expect(buttonWith("needs the agent")).toBeDefined();
    expect(buttonWith("needs attention")).toBeUndefined();
  });

  it("marks a command that exited nonzero as failed even when its call completed", async () => {
    await openGroup([command({ exitCode: 2 })]);
    expect(host.querySelector("[data-tool-row] .text-destructive")).not.toBeNull();
  });

  it("does not claim a command finished when the turn ended without its result", () => {
    act(() => {
      root.render(<AgentConversation session={{ ...session, status: "idle" }} events={[event(1, "command.started", { itemId: "c", title: "bun run migrate", status: "inProgress", data: { type: "commandExecution", command: "bun run migrate" } })]} onResolve={() => {}} />);
    });
    act(() => buttonWith("Ran 1 command")!.click());
    expect(host.querySelector("[data-tool-title]")?.textContent).toBe("Did not finish: bun run migrate");
  });

  it("shows why an edit failed above the change it tried", () => {
    mount([event(1, "tool.completed", { itemId: "e", title: "File a.txt", status: "failed", data: { kind: "edit", path: "/repo/a.txt", content: [
      { type: "diff", path: "/repo/a.txt", oldText: "one\n", newText: "two\n" },
      { type: "content", content: { type: "text", text: "user denied permission" } },
    ] } })]);
    act(() => host.querySelector<HTMLButtonElement>("[data-activity-group] button")!.click());
    expect(host.textContent).toContain("user denied permission");
  });

  it("says nothing about a zero exit", async () => {
    await openGroup([command({ exitCode: 0 })]);
    expect(host.textContent).not.toMatch(/exit \S/);
    expect(buttonWith("needs the agent")).toBeUndefined();
  });

  it("renders no exit code when the provider reports none", async () => {
    await openGroup([command({})]);
    expect(host.textContent).not.toMatch(/exit \S/);
  });

  it("expands into a terminal block with a prompt line and dimmed output", async () => {
    await openGroup([command({ exitCode: 0 })]);
    act(() => buttonWith("Ran bun run migrate")!.click());
    expect(host.textContent).toContain("❯");
    expect(host.textContent).toContain("92 rows");
  });
});

describe("readable commands", () => {
  const claudeBash = (id: number, command: string, description: string | undefined, output: string) => event(id, "command.completed", {
    title: command, text: output,
    data: { type: "tool_use", name: "Bash", input: { command, ...(description ? { description } : {}) }, command },
  });
  const rowButton = (title: string) =>
    [...host.querySelectorAll<HTMLButtonElement>("[data-tool-row] button")].find(button => button.querySelector("[data-tool-title]")?.textContent === title);

  it("leads with the harness's own description and trails the command", () => {
    mount([claudeBash(1, "ls tools/ 2>/dev/null; df -h /Users/x | tail -1", "Look around tools/ before reproducing", "litellm.yaml\n")]);
    openActivity();
    const row = host.querySelector("[data-tool-row]")!;
    expect(row.querySelector("[data-tool-title]")?.textContent).toBe("Look around tools/ before reproducing");
    expect(row.querySelector("[data-tool-command]")?.textContent).toBe("ls tools/ 2>/dev/null; df -h /Users/x | tail -1");
    expect(row.querySelector('[data-effect="read"]')?.textContent).toBe("read-only");
  });

  it("names a call by what it does when the harness gave no description", () => {
    mount([event(1, "command.completed", { title: "x", data: { type: "commandExecution", command: `/bin/zsh -lc "sed -n '1,40p' service/chat.go"`, aggregatedOutput: "package service\n" } })]);
    openActivity();
    expect(host.querySelector("[data-tool-title]")?.textContent).toBe("Read chat.go");
    expect(host.querySelector("[data-tool-command]")?.textContent).toBe("sed -n '1,40p' service/chat.go");
  });

  it("opens a chain on its numbered steps, with the raw output one tab away", () => {
    mount([claudeBash(1, "ls tools/ 2>/dev/null; cat .gitignore | head -50; python3 repro.py", "Check the repro setup", "ok\n")]);
    openActivity();
    expect(host.querySelector('[data-effect="exec"]')?.textContent).toBe("runs code");
    act(() => rowButton("Check the repro setup")!.click());
    const steps = [...host.querySelectorAll("[data-command-steps] li")];
    expect(steps).toHaveLength(3);
    expect(steps[0].textContent).toContain("errors hidden");
    expect(steps[1].textContent).toContain("first 50 lines");
    expect(host.textContent).not.toContain("❯");
    act(() => buttonWith("Output")!.click());
    expect(host.textContent).toContain("❯");
    expect(host.textContent).toContain("ok");
  });

  it("draws a gh pr view as the PR it describes, body tables and all", () => {
    const pr = { number: 70, title: "Reproduce the over-length crash", state: "OPEN", headRefName: "fix/x", baseRefName: "main", body: "| Check | Result |\n|---|---|\n| Harness | PASS |\n", files: [] };
    mount([event(1, "command.completed", { title: "x", data: { type: "commandExecution", command: "gh pr view 70 --json title,body,state", aggregatedOutput: JSON.stringify(pr) } })]);
    openActivity();
    act(() => rowButton("Read PR #70")!.click());
    const drawn = host.querySelector('[data-structured="gh-pr"]')!;
    expect(drawn.textContent).toContain("Reproduce the over-length crash");
    expect(drawn.querySelector("table")?.textContent).toContain("Harness");
    act(() => buttonWith("Output")!.click());
    expect(host.textContent).toContain('"number":70');
  });

  describe("the Now card", () => {
    const todos = event(1, "tool.completed", {
      itemId: "todo", title: "TodoWrite",
      data: { type: "tool_use", name: "TodoWrite", input: { todos: [
        { content: "Understand PR #70", status: "completed" },
        { content: "Verify the fix", status: "in_progress" },
        { content: "Write the review", status: "pending" },
      ] } },
    });
    const running = event(2, "command.started", {
      itemId: "run", title: "python3 repro.py", status: "inProgress",
      data: { type: "tool_use", name: "Bash", input: { command: "python3 repro.py --rounds 5", description: "Run the reproduction, 5 rounds" }, command: "python3 repro.py --rounds 5" },
    });
    const progress = event(0, "command.output_delta", { itemId: "run", sequence: 3, status: "inProgress", text: "round 1/5 ok\n\nround 2/5 ok\nround 3/5 scheduling\n" });

    it("says what the live call is for, its newest output, and the plan around it", () => {
      mount([todos, running, progress]);
      const card = host.querySelector("[data-now-card]")!;
      expect(card).not.toBeNull();
      expect(card.textContent).toContain("Run the reproduction, 5 rounds");
      expect(card.textContent).toContain("python3 repro.py --rounds 5");
      expect([...card.querySelectorAll("[data-now-tail] span")].map(line => line.textContent)).toEqual(["round 1/5 ok", "round 2/5 ok", "round 3/5 scheduling"]);
      expect([...card.querySelectorAll("[data-now-plan] li")].map(step => step.getAttribute("data-state"))).toEqual(["done", "active", "pending"]);
    });

    it("is gone once the turn ends", () => {
      mount([todos, running, progress]);
      act(() => {
        root.render(<AgentConversation session={{ ...session, status: "idle" } as Session} events={[todos, running, progress]} onResolve={() => {}} />);
      });
      expect(host.querySelector("[data-activity-group]")).not.toBeNull();
      expect(host.querySelector("[data-now-card]")).toBeNull();
    });

    it("leaves a live check to its check row", () => {
      mount([event(1, "command.started", { itemId: "t", title: "bun test", status: "inProgress", data: { type: "commandExecution", command: "bun test" } })]);
      expect(host.querySelector("[data-now-card]")).toBeNull();
    });
  });

  it("keeps a single plain command as just its terminal", () => {
    mount([claudeBash(1, "bun run migrate", undefined, "92 rows")]);
    openActivity();
    act(() => rowButton("Ran bun run migrate")!.click());
    expect(host.querySelector("[data-command-panel]")).toBeNull();
    expect(host.textContent).toContain("❯");
  });
});

describe("three layers", () => {
  const read = (id: number, path: string) => event(id, "tool.completed", {
    title: `Read ${path}`, data: { type: "readFile", path },
  });

  it("keeps reads, searches, and edits in one activity section", () => {
    mount([
      read(1, "src-tauri/src/lib.rs"),
      event(2, "tool.completed", { title: "grep", data: { name: "Grep", input: { pattern: "resume" } } }),
      fileChange({ id: 3, sequence: 3, itemId: "i-3" }),
    ]);
    openActivity();
    expect(host.querySelectorAll("[data-activity-group]")).toHaveLength(1);
    expect(host.textContent).not.toContain("Explored");
  });

  it("puts each action in the shared activity section with the patch still visible", () => {
    mount([read(1, "src-tauri/src/lib.rs"), fileChange({ id: 2, sequence: 2, itemId: "i-2" })]);
    openActivity();
    const activity = host.querySelector("[data-activity-group]");
    expect(activity?.querySelectorAll("[data-tool-row]")).toHaveLength(2);
    expect(buttonWith("Edited lib.rs")?.closest("[data-activity-group]")).toBe(activity);
    expect(buttonWith("Read lib.rs")?.closest("[data-activity-group]")).toBe(activity);
    expect(host.querySelector(".stx")).not.toBeNull();
    // The basename appears once per action, with the parent path as context.
    expect(buttonWith("Read lib.rs")?.closest("[data-tool-row]")?.textContent).toBe("Read lib.rssrc-tauri/src");
  });

  it("does not reorder the transcript to tidy it", () => {
    mount([
      read(1, "a.rs"),
      fileChange({ id: 2, sequence: 2, itemId: "i-2" }),
      read(3, "b.rs"),
    ]);
    openActivity();
    const text = host.textContent ?? "";
    expect(text.indexOf("Read a.rs")).toBeLessThan(text.indexOf("Edited lib.rs"));
    expect(text.indexOf("Edited lib.rs")).toBeLessThan(text.indexOf("Read b.rs"));
  });

  it("keeps a plan in stream order without splitting the run around it", () => {
    // A plan update is the model narrating work in progress, so it travels
    // with the run rather than cutting it in two. It keeps its place in the
    // timeline: between the command before it and the command after it.
    mount([
      event(1, "command.completed", { title: "bun test", data: { type: "commandExecution", command: "bun test" } }),
      event(2, "plan.updated", { title: "Next step", data: { steps: [{ step: "Run tests", status: "completed" }] } }),
      event(3, "command.completed", { title: "bun run check", data: { type: "commandExecution", command: "bun run check" } }),
    ]);
    expect([...host.querySelectorAll("button")].filter(btn => btn.textContent?.includes("Ran 2 commands"))).toHaveLength(1);
    act(() => buttonWith("Ran 2 commands")!.click());
    // Checks are labelled by the command as typed; the order is what matters.
    const expanded = host.querySelector("[data-activity-group] > div:last-child")!.textContent ?? "";
    expect(expanded.indexOf("bun test")).toBeLessThan(expanded.indexOf("Next step"));
    expect(expanded.indexOf("Next step")).toBeLessThan(expanded.indexOf("bun run check"));
  });

  it("preserves multiple distinct plan items without dropping", () => {
    mount([
      event(1, "command.completed", { title: "bun test", data: { type: "commandExecution", command: "bun test" } }),
      event(2, "plan.updated", { itemId: "plan-1", title: "Plan Phase 1", data: { steps: [{ step: "Phase 1", status: "completed" }] } }),
      event(3, "plan.updated", { itemId: "plan-2", title: "Plan Phase 2", data: { steps: [{ step: "Phase 2", status: "inProgress" }] } }),
      event(4, "command.completed", { title: "bun run check", data: { type: "commandExecution", command: "bun run check" } }),
    ]);
    act(() => buttonWith("Ran 2 commands")!.click());
    expect(host.textContent).toContain("Plan Phase 1");
    expect(host.textContent).toContain("Plan Phase 2");
  });

  it("preserves reasoning order when a thought occurs after commands", () => {
    mount([
      event(1, "command.completed", { title: "bun test", data: { type: "commandExecution", command: "bun test" } }),
      event(2, "reasoning.completed", { itemId: "r-after", text: "Post-execution thought reflection", status: "completed" }),
    ]);
    const fullText = host.textContent ?? "";
    const commandIndex = fullText.indexOf("Ran 1 command");
    const reasoningIndex = fullText.indexOf("Thought for a moment");
    expect(commandIndex).toBeGreaterThan(-1);
    expect(reasoningIndex).toBeGreaterThan(commandIndex);
    expect(fullText).toContain("Post-execution thought reflection");
  });

  it("keeps exploratory CLI commands in the same chronological activity list", () => {
    mount([
      event(1, "command.completed", { title: "cat src/auth.rs", data: { type: "commandExecution", command: "cat src/auth.rs" } }),
      event(2, "command.completed", { title: "git status", data: { type: "commandExecution", command: "git status" } }),
    ]);
    expect(host.textContent).toContain("Read 2 files");
    act(() => buttonWith("Read 2 files")!.click());
    expect(host.querySelectorAll("[data-activity-group]")).toHaveLength(1);
    expect(host.textContent).toContain("Read auth.rs");
    expect(host.textContent).toContain("Checked git status");
    expect(host.querySelectorAll("[data-tool-row]")).toHaveLength(2);
  });

  it("interleaves live-only rows into durable history by causal anchor", () => {
    // Streamed frames carry sequence 0 until persisted. The reply that
    // followed a durably sequenced tool card must render below it — not
    // hoisted above the turn, and not pinned under later durable rows.
    const entries: SessionEntry[] = [
      forestEntry("e1", null, 1, "user.message", { text: "where does it live?", role: "user" }),
      forestEntry("e2", "e1", 2, "command.started", { itemId: "t1", title: "bun test", status: "inProgress", data: { type: "commandExecution", command: "bun test" } }),
      forestEntry("e3", "e2", 3, "command.completed", { itemId: "t1", title: "bun test", status: "completed", data: { type: "commandExecution", command: "bun test" } }),
    ];
    const live = [
      event(2, "command.started", { itemId: "t1", title: "bun test", status: "inProgress", data: { type: "commandExecution", command: "bun test" } }),
      event(3, "command.completed", { itemId: "t1", title: "bun test", status: "completed", data: { type: "commandExecution", command: "bun test" } }),
      event(0, "message.delta", { sequence: 0, itemId: "m1", role: "assistant", status: "streaming", text: "Found it in the session store." }),
    ];
    act(() => {
      root.render(<AgentConversation session={session} events={live} forestEntries={entries} activeLeafId="e3" onResolve={() => {}} />);
    });
    const text = host.textContent ?? "";
    expect(text.indexOf("Ran 1 command")).toBeGreaterThan(text.indexOf("where does it live?"));
    expect(text.indexOf("Found it in the session store.")).toBeGreaterThan(text.indexOf("Ran 1 command"));
  });

  it("renders an unnamed first reply once when the forest and live stream both carry it", () => {
    const reply = "Hi — what would you like to work on in Bridge?";
    const entries: SessionEntry[] = [
      forestEntry("e1", null, 1, "user.message", { itemId: "u1", text: "hi", role: "user" }),
      forestEntry("e2", "e1", 2, "assistant.message", { itemId: "acp-message-1", text: reply, role: "assistant", status: "completed" }),
    ];
    const live = [
      event(1, "message.completed", { itemId: "u1", role: "user", status: "completed", text: "hi" }),
      event(0, "message.delta", { sequence: 0, itemId: null, role: "assistant", status: "streaming", text: reply }),
      event(2, "message.completed", { itemId: "acp-message-1", role: "assistant", status: "completed", text: reply }),
    ];
    act(() => {
      root.render(<AgentConversation session={session} events={live} forestEntries={entries} activeLeafId="e2" onResolve={() => {}} />);
    });
    const occurrences = host.textContent?.split(reply).length ?? 0;
    expect(occurrences).toBe(2);
  });

  it("keeps a reply that streamed before its tools above their cards after it persists", () => {
    // The forest sequences an assistant message at completion time — after
    // tool entries it causally preceded. The live window watched the text
    // stream first, so the merged row takes that earlier anchor.
    const entries: SessionEntry[] = [
      forestEntry("e1", null, 1, "user.message", { itemId: "u1", text: "where does it live?", role: "user" }),
      forestEntry("e2", "e1", 2, "command.started", { itemId: "t1", title: "bun test", status: "inProgress", data: { type: "commandExecution", command: "bun test" } }),
      forestEntry("e3", "e2", 3, "command.completed", { itemId: "t1", title: "bun test", status: "completed", data: { type: "commandExecution", command: "bun test" } }),
      forestEntry("e4", "e3", 4, "assistant.message", { itemId: "m1", text: "Let me look at the store first.", role: "assistant", status: "completed" }),
    ];
    const live = [
      event(1, "message.completed", { itemId: "u1", role: "user", status: "completed", text: "where does it live?" }),
      event(0, "message.delta", { sequence: 0, itemId: "m1", role: "assistant", status: "streaming", text: "Let me look at the store first." }),
      event(2, "command.started", { itemId: "t1", title: "bun test", status: "inProgress", data: { type: "commandExecution", command: "bun test" } }),
      event(3, "command.completed", { itemId: "t1", title: "bun test", status: "completed", data: { type: "commandExecution", command: "bun test" } }),
      event(4, "message.completed", { itemId: "m1", role: "assistant", status: "completed", text: "Let me look at the store first." }),
    ];
    act(() => {
      root.render(<AgentConversation session={session} events={live} forestEntries={entries} activeLeafId="e4" onResolve={() => {}} />);
    });
    const text = host.textContent ?? "";
    expect(text.indexOf("Let me look at the store first.")).toBeGreaterThan(text.indexOf("where does it live?"));
    expect(text.indexOf("Ran 1 command")).toBeGreaterThan(text.indexOf("Let me look at the store first."));
  });

  it("renders replayed forest reasoning as collapsible Thought for a moment", () => {
    const reasoningEntry: SessionEntry = {
      id: "r1",
      sessionId: "s",
      parentEntryId: null,
      sequence: 1,
      semanticSchemaVersion: 2,
      kind: "reasoning.completed",
      payload: { text: "Thinking deeply about architecture", status: "completed" },
      providerEventId: null,
      contextVisibility: "eligible" as const,
      tokenEstimate: null,
      createdAt: "now",
    };
    act(() => {
      root.render(<AgentConversation session={session} events={[]} forestEntries={[reasoningEntry]} activeLeafId="r1" onResolve={() => {}} />);
    });
    expect(host.textContent).toContain("Thought for a moment");
    expect(host.textContent).toContain("Thinking deeply about architecture");
    expect(host.textContent).not.toContain("Reasoning completed");
  });

  it("draws a thought once when the forest catches up with it", () => {
    // A thought carries no provider item id on most harnesses, so its live row
    // and its stored twin are keyed from two id spaces that never agree. The
    // merge has to recognise them as one row on the text itself, or the Thinking
    // card prints the same paragraph twice.
    const thought = "Confirmed: while a turn is live, messages get miscategorized as tools.";
    const entries = [
      forestEntry("e1", null, 1, "user.message", { text: "fix the transcript", role: "user", status: "completed" }),
      forestEntry("e2", "e1", 41, "reasoning.completed", { text: thought, status: "completed" }),
    ];
    const live = [
      event(1, "message.completed", { itemId: null, role: "user", status: "completed", text: "fix the transcript" }),
      event(41, "reasoning.completed", { itemId: null, status: "completed", text: thought }),
    ];
    act(() => {
      root.render(<AgentConversation session={session} events={live} forestEntries={entries} activeLeafId="e2" onResolve={() => {}} />);
    });
    // One card, settled, holding the thought once. It is the same component in
    // both states: nothing here hides thinking, it stops repeating it.
    const thinking = host.querySelector("[data-thinking]");
    expect(host.querySelectorAll("[data-thinking]")).toHaveLength(1);
    expect(thinking?.getAttribute("data-thinking")).toBe("completed");
    expect(thinking?.querySelector("summary")?.textContent).toContain("Thought for a moment");
    // Once as the collapsed summary's preview, once in the body it opens to.
    expect(thinking?.querySelector(".md")?.textContent?.split(thought).length ?? 0).toBe(2);
  });

  it("keeps one thought card on screen when the body it streamed arrives", () => {
    // A thought's live row and its stored twin are paired on text, so their ids
    // never met. Dropping the doubled row is only half of it. The survivor also
    // has to be keyed as the row already on screen, or the card the reader was
    // watching mid-thought plays its exit while the settled one enters and both
    // are drawn at once, which is the same double this branch set out to remove.
    const opened = "Confirmed: while a turn is live, messages get misc";
    const whole = "Confirmed: while a turn is live, messages get miscategorized as tools.";
    const live = [
      event(1, "message.completed", { itemId: null, role: "user", status: "completed", text: "fix the transcript" }),
      event(0, "reasoning.started", { itemId: null, status: "streaming", text: opened }),
    ];
    const entries = [
      forestEntry("e1", null, 1, "user.message", { text: "fix the transcript", role: "user", status: "completed" }),
      forestEntry("e2", "e1", 41, "reasoning.completed", { text: whole, status: "completed" }),
    ];
    act(() => {
      root.render(<AgentConversation session={session} events={live} forestEntries={[]} onResolve={() => {}} />);
    });
    const streaming = host.querySelector("[data-thinking]");
    expect(streaming?.getAttribute("data-thinking")).toBe("streaming");
    expect(streaming?.textContent).toContain(opened);
    act(() => {
      root.render(<AgentConversation session={session} events={live} forestEntries={entries} activeLeafId="e2" onResolve={() => {}} />);
    });
    const cards = [...host.querySelectorAll("[data-thinking]")];
    expect(cards).toHaveLength(1);
    expect(cards[0].getAttribute("data-thinking")).toBe("completed");
    expect(cards[0].textContent).toContain(whole);
  });

  it("collapses live streaming thinking by default with the latest line preview and preserves open state when it settles", () => {
    const initial = [
      event(1, "reasoning.started", {
        itemId: "r-live",
        status: "streaming",
        text: "First paragraph of reasoning\nSecond paragraph of reasoning",
      }),
    ];
    act(() => {
      root.render(<AgentConversation session={session} events={initial} onResolve={() => {}} />);
    });

    const details = host.querySelector<HTMLDetailsElement>('[data-thinking="streaming"]')!;
    expect(details).not.toBeNull();
    expect(details.tagName).toBe("DETAILS");
    expect(details.open).toBe(false);
    // The live harness mark lives on the persistent tail row, not duplicated inside Reasoning.
    expect(details.querySelector("[data-thinking-row]")).toBeNull();
    expect(host.querySelectorAll("[data-turn-status] [data-thinking-row]")).toHaveLength(1);

    const summary = details.querySelector("summary")!;
    expect(summary.textContent).toContain("Thinking");
    expect(summary.textContent).toContain("Second paragraph of reasoning");
    expect(summary.textContent).not.toContain("First paragraph of reasoning");

    const body = details.querySelector<HTMLElement>("[data-thinking-body]")!;
    expect(body).not.toBeNull();
    expect(body.className).toContain("max-h-48");
    expect(body.className).toContain("overflow-y-auto");
    expect(body.contains(summary)).toBe(false);

    // Expanding while streaming opens the body and keeps it open through new deltas and completion.
    act(() => { summary.click(); });
    expect(details.open).toBe(true);

    const updated = [
      event(1, "reasoning.started", {
        itemId: "r-live",
        status: "streaming",
        text: "First paragraph of reasoning\nSecond paragraph of reasoning\nThird paragraph of reasoning",
      }),
    ];
    act(() => {
      root.render(<AgentConversation session={session} events={updated} onResolve={() => {}} />);
    });
    expect(host.querySelector<HTMLDetailsElement>('[data-thinking="streaming"]')?.open).toBe(true);
    expect(host.querySelector("[data-thinking-body]")?.textContent).toContain("Third paragraph of reasoning");

    const settled = [
      event(1, "reasoning.completed", {
        itemId: "r-live",
        status: "completed",
        text: "First paragraph of reasoning\nSecond paragraph of reasoning\nThird paragraph of reasoning",
        data: { durationMs: 4200 },
      }),
    ];
    act(() => {
      root.render(<AgentConversation session={session} events={settled} onResolve={() => {}} />);
    });
    const completed = host.querySelector<HTMLDetailsElement>('[data-thinking="completed"]')!;
    expect(completed).toBe(details);
    expect(completed.open).toBe(true);
    expect(completed.querySelector("summary")?.textContent).toContain("Thought for 4s");
  });

  it("keeps a collapsed streaming thought collapsed when it settles", () => {
    const live = [
      event(1, "reasoning.started", { itemId: "r-closed", status: "streaming", text: "Checking build graph" }),
    ];
    act(() => {
      root.render(<AgentConversation session={session} events={live} onResolve={() => {}} />);
    });
    const streaming = host.querySelector<HTMLDetailsElement>('[data-thinking="streaming"]')!;
    expect(streaming.open).toBe(false);

    const settled = [
      event(1, "reasoning.completed", { itemId: "r-closed", status: "completed", text: "Checking build graph", data: { durationMs: 2100 } }),
    ];
    act(() => {
      root.render(<AgentConversation session={session} events={settled} onResolve={() => {}} />);
    });
    const completed = host.querySelector<HTMLDetailsElement>('[data-thinking="completed"]')!;
    expect(completed).toBe(streaming);
    expect(completed.open).toBe(false);
    expect(completed.querySelector("summary")?.textContent).toContain("Thought for 2s");
  });

  it("auto-scrolls an expanded streaming thought, pauses on user scroll up, and resumes at the bottom", () => {
    const first = [
      event(1, "reasoning.started", { itemId: "r-scroll", status: "streaming", text: "Step 1\nStep 2" }),
    ];
    act(() => {
      root.render(<AgentConversation session={session} events={first} onResolve={() => {}} />);
    });
    const details = host.querySelector<HTMLDetailsElement>('[data-thinking="streaming"]')!;
    const body = details.querySelector<HTMLDivElement>("[data-thinking-body]")!;
    Object.defineProperty(body, "clientHeight", { configurable: true, value: 192 });
    Object.defineProperty(body, "scrollHeight", { configurable: true, value: 360 });

    // Opening jumps to the bottom (360 - 192 = 168).
    act(() => { details.querySelector("summary")?.click(); });
    expect(details.open).toBe(true);
    expect(body.scrollTop).toBe(168);

    // Streaming more text follows the tail (460 - 192 = 268).
    Object.defineProperty(body, "scrollHeight", { configurable: true, value: 460 });
    act(() => {
      root.render(<AgentConversation session={session} events={[
        event(1, "reasoning.started", { itemId: "r-scroll", status: "streaming", text: "Step 1\nStep 2\nStep 3" }),
      ]} onResolve={() => {}} />);
    });
    expect(body.scrollTop).toBe(268);

    // Scrolling up unpins and holds position on subsequent chunks.
    body.scrollTop = 60;
    act(() => { body.dispatchEvent(new Event("scroll")); });
    Object.defineProperty(body, "scrollHeight", { configurable: true, value: 560 });
    act(() => {
      root.render(<AgentConversation session={session} events={[
        event(1, "reasoning.started", { itemId: "r-scroll", status: "streaming", text: "Step 1\nStep 2\nStep 3\nStep 4" }),
      ]} onResolve={() => {}} />);
    });
    expect(body.scrollTop).toBe(60);

    // Scrolling back to the bottom re-pins and follows new chunks (640 - 192 = 448).
    body.scrollTop = 368;
    act(() => { body.dispatchEvent(new Event("scroll")); });
    Object.defineProperty(body, "scrollHeight", { configurable: true, value: 640 });
    act(() => {
      root.render(<AgentConversation session={session} events={[
        event(1, "reasoning.started", { itemId: "r-scroll", status: "streaming", text: "Step 1\nStep 2\nStep 3\nStep 4\nStep 5" }),
      ]} onResolve={() => {}} />);
    });
    expect(body.scrollTop).toBe(448);
  });
});

describe("thinking visibility", () => {
  const hideThinking = () => localStorage.setItem(SHOW_THINKING_STORAGE_KEY, "false");

  it("keeps the persistent Thinking tail row and drops reasoning rows when hidden", () => {
    hideThinking();
    mount([event(1, "reasoning.started", { itemId: null, status: "streaming", text: "Checking the reducer" })]);
    expect(host.querySelector("[data-thinking]")).toBeNull();
    const status = host.querySelector('[data-turn-status="streaming_thought"]')!;
    expect(status).not.toBeNull();
    expect(status.querySelector("[data-thinking-row]")).not.toBeNull();
    expect(status.textContent).toContain("Thinking");
    expect(host.textContent).not.toContain("Checking the reducer");
  });

  it("leaves no row, text or gap behind a settled thought", () => {
    hideThinking();
    mount([event(1, "reasoning.completed", { itemId: null, status: "completed", text: "All done thinking" })]);
    expect(host.querySelector("[data-thinking]")).toBeNull();
    expect(host.querySelector("[data-conversation-content] [data-thinking-row]")).toBeNull();
    expect(host.querySelector("[data-conversation-content]")?.children).toHaveLength(0);
    expect(host.textContent).not.toContain("All done thinking");
    expect(host.textContent).not.toContain("Thought for");
  });

  it("still shows thinking by default", () => {
    mount([event(1, "reasoning.completed", { itemId: null, status: "completed", text: "All done thinking" })]);
    expect(host.querySelector('[data-thinking="completed"]')).not.toBeNull();
    expect(host.textContent).toContain("All done thinking");
  });
});

describe("run trailer", () => {
  const parallelCommand = (id: number, at: string) =>
    event(id, "command.completed", {
      title: `cargo test ${id}`,
      createdAt: at,
      data: { type: "commandExecution", command: `cargo test ${id}`, durationMs: 10000, aggregatedOutput: "ok", exitCode: 0 },
    });

  it("reports the run's wall-clock span, not the summed duration of overlapping calls", () => {
    // Two calls run in parallel: same start, 10s each. The trailer must read the
    // union of their windows (~10s), never the doubled sum (20s).
    mount([parallelCommand(1, "2026-01-01T00:00:00.000Z"), parallelCommand(2, "2026-01-01T00:00:00.000Z")]);
    expect(host.textContent).toContain("Worked for 10s");
    expect(host.textContent).not.toContain("20s");
  });
});

describe("activity timeline", () => {
  it("draws one borderless Worked for header over the run", () => {
    mount([event(1, "command.completed", {
      title: "git status",
      createdAt: "2026-01-01T00:00:00.000Z",
      data: { type: "commandExecution", command: "git status", durationMs: 4000, exitCode: 0 },
    })]);
    const group = host.querySelector("[data-activity-group]")!;
    expect(group.className).not.toMatch(/\bborder\b/);
    expect(buttonWith("Worked for 4s")).toBeDefined();
    expect(host.textContent).not.toContain("Activity");
  });

  it("cuts a long summary short instead of pushing the chevron out of a narrow chat", () => {
    mount([event(1, "command.completed", {
      title: "bun run migrate",
      createdAt: "2026-01-01T00:00:00.000Z",
      data: { type: "commandExecution", command: "bun run migrate", durationMs: 4000, exitCode: 0 },
    })]);
    const summary = [...activityToggle().querySelectorAll("span")].find(span => span.textContent === "Ran 1 command")!;
    expect(summary.classList.contains("truncate")).toBe(true);
    expect(summary.classList.contains("shrink-0")).toBe(false);
  });

  it("wears the git mark on git work and a connector logo on a known MCP server", () => {
    mount([
      event(1, "command.completed", { itemId: "g", title: "git diff", data: { type: "commandExecution", command: "git diff", exitCode: 0 } }),
      event(2, "tool.completed", { itemId: "n", title: "search", data: { name: "mcp__notion__search" } }),
      event(3, "tool.completed", { itemId: "x", title: "lookup", data: { name: "mcp__acme__lookup" } }),
    ]);
    act(() => host.querySelector<HTMLButtonElement>("[data-activity-group] > button")!.click());
    const rows = [...host.querySelectorAll("[data-tool-row]")];
    expect(rows).toHaveLength(3);
    // Stroke-drawn git mark, the Notion path, and the lucide wrench fallback.
    expect(rows[0].querySelector('svg[stroke="currentColor"]')).not.toBeNull();
    expect(rows[1].textContent).toContain("Used notion");
    expect(rows[1].querySelector("svg path[fill='currentColor']")).not.toBeNull();
    expect(rows[2].querySelector(".lucide-wrench")).not.toBeNull();
  });
});

describe("mid-turn narration", () => {
  // The live channel carries persisted frames under their forest kind. Before
  // the forest poll catches up, the model's updates must still split the run
  // and read as prose, not fold into the Working group as "used N tools".
  it("shows each update between the runs it narrates, before the forest has it", () => {
    const command = (id: number, cmd: string) => event(id, "command.completed", { itemId: `c${id}`, title: cmd, data: { type: "commandExecution", command: cmd, exitCode: 0 } });
    mount([
      event(1, "user.message", { itemId: "u1", role: "user", text: "Do it yourself" }),
      event(2, "message.started", { itemId: "m1", role: "assistant", status: "started", text: "" }),
      event(3, "assistant.message", { itemId: "m1", role: "assistant", text: "Now committing the test contract." }),
      command(4, "git add testing"),
      command(5, "git commit"),
      event(6, "message.started", { itemId: "m2", role: "assistant", status: "started", text: "" }),
      event(7, "assistant.message", { itemId: "m2", role: "assistant", text: "Next I'm running the checks." }),
      command(8, "bun run test"),
    ]);
    const text = host.textContent ?? "";
    expect(text).toContain("Now committing the test contract.");
    expect(text).toContain("Next I'm running the checks.");
    expect(text).not.toMatch(/used \d+ tools?/i);
    expect(host.querySelectorAll("[data-activity-group]")).toHaveLength(2);
    expect(text.indexOf("Now committing")).toBeLessThan(text.indexOf("Next I'm running"));
    // One bubble per message: the replay and its forest twin never double up.
    expect(text.split("Now committing the test contract.")).toHaveLength(2);
  });
});

describe("check rows", () => {
  const run = (id: number, command: string, data: Record<string, unknown>, overrides: Partial<AgentEvent> = {}) =>
    event(id, "command.completed", { itemId: `c${id}`, title: command, data: { type: "commandExecution", command, ...data }, ...overrides });

  it("lists a run's checks under the folded header, like the Verifying card", () => {
    mount([
      run(1, "rg TokenStore src", { exitCode: 0 }),
      run(2, "bun run test", { exitCode: 0, durationMs: 41000, aggregatedOutput: "Tests  2677 passed (2677)" }),
      run(3, "bun run build", { exitCode: 0, aggregatedOutput: "✓ built in 6.76s" }),
    ]);
    const list = host.querySelector("[data-check-list]")!;
    expect(list).not.toBeNull();
    const rows = [...list.querySelectorAll("[data-tool-row]")];
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain("bun run test");
    expect(rows[0].textContent).toContain("Test");
    expect(rows[0].textContent).toContain("2677 tests passed");
    expect(rows[0].textContent).toContain("Passed");
    expect(rows[0].querySelector(".text-success")).not.toBeNull();
    expect(rows[1].textContent).toContain("built in 6.76s");
    // The exploratory search is work, not a result: it stays folded away.
    expect(list.textContent).not.toContain("rg TokenStore");
  });

  it("marks a check failed on a nonzero exit or reported failures, and running while live", () => {
    mount([
      run(1, "cargo test", { exitCode: 0, aggregatedOutput: "test result: FAILED. 214 passed; 2 failed; 0 ignored" }),
      run(2, "bun run build", {}, { kind: asWireKind("command.started"), status: "inProgress" }),
    ]);
    const rows = [...host.querySelectorAll("[data-check-list] [data-tool-row]")];
    expect(rows[0].textContent).toContain("Failed");
    expect(rows[0].textContent).toContain("2 failed · 214 passed");
    expect(rows[1].textContent).toContain("Running");
    expect(rows[1].querySelector("[data-skeleton-dot]")).not.toBeNull();
  });

  it("fails a zero-exit run whose test file failed to collect, and flags the group for the agent", () => {
    // `vitest run | cat` without pipefail exits 0 while a suite failed.
    mount([run(1, "bunx vitest run | cat", { exitCode: 0, aggregatedOutput: " Test Files  1 failed | 1 passed (2)\n      Tests  1 passed (1)" })]);
    const row = host.querySelector("[data-check-list] [data-tool-row]")!;
    expect(row.textContent).toContain("Failed");
    expect(row.textContent).toContain("1 file failed · 1 passed");
    expect(row.textContent).not.toContain("Passed");
    expect(buttonWith("needs the agent")).toBeDefined();
    expect(buttonWith("needs attention")).toBeUndefined();
  });

  it("keeps only the latest run of a repeated check", () => {
    mount([
      run(1, "bun run test", { exitCode: 1, aggregatedOutput: "Tests  1 failed | 10 passed (11)" }),
      run(2, "bun run test", { exitCode: 0, aggregatedOutput: "Tests  11 passed (11)" }),
    ]);
    const rows = [...host.querySelectorAll("[data-check-list] [data-tool-row]")];
    expect(rows).toHaveLength(1);
    expect(rows[0].textContent).toContain("11 tests passed");
  });
});

describe("failed run expansion", () => {
  const run = (id: number, command: string, data: Record<string, unknown>) =>
    event(id, "command.completed", { itemId: `c${id}`, title: command, data: { type: "commandExecution", command, ...data } });

  it("opens a failed run on its failures, and keeps the rest one click away", () => {
    mount([
      run(1, "bun run test", { exitCode: 1, aggregatedOutput: "1 failed" }),
      run(2, "git status", { exitCode: 0 }),
      run(3, "cargo build", { exitCode: 0 }),
    ]);
    expect(buttonWith("needs the agent")).toBeDefined();
    act(() => buttonWith("needs the agent")!.click());
    const rows = [...host.querySelectorAll("[data-tool-row]")];
    expect(rows).toHaveLength(1);
    expect(rows[0].textContent).toContain("bun run test");
    expect(rows[0].textContent).not.toContain("git status");
    act(() => host.querySelector<HTMLButtonElement>("[data-show-all-steps]")!.click());
    expect([...host.querySelectorAll("[data-tool-row]")]).toHaveLength(3);
    expect(host.querySelector("[data-show-all-steps]")).toBeNull();
  });

  it("still opens a healthy run whole", () => {
    act(() => {
      root.render(<AgentConversation session={{ ...session, status: "idle" }} events={[run(1, "bun run migrate", { exitCode: 0 }), run(2, "bun run seed", { exitCode: 0 })]} onResolve={() => {}} />);
    });
    act(() => buttonWith("Ran 2 commands")!.click());
    expect([...host.querySelectorAll("[data-tool-row]")]).toHaveLength(2);
    expect(host.querySelector("[data-show-all-steps]")).toBeNull();
  });
});

describe("turn liveness", () => {
  const started = () => event(1, "command.started", {
    itemId: "c1", title: "bun run test", status: "inProgress",
    data: { type: "commandExecution", command: "bun run test" },
  });

  it("keeps a live check running while the turn is active", () => {
    mount([started()]);
    expect(buttonWith("Working")).toBeDefined();
    expect(host.textContent).toContain("Running");
  });

  it("stops claiming live work once the turn is over", () => {
    act(() => {
      root.render(<AgentConversation session={{ ...session, status: "idle" }} events={[started()]} onResolve={() => {}} />);
    });
    expect(buttonWith("Working")).toBeUndefined();
    expect(host.textContent).not.toContain("Running");
    // The item keeps the status the provider gave it; the presentation just
    // stops claiming a turn that is no longer running.
    expect(host.textContent).toContain("Pending");
    expect(buttonWith("Ran 1 command")).toBeDefined();
  });
});

describe("forest bookkeeping", () => {
  const renderForest = (entries: SessionEntry[]) => act(() => {
    root.render(<AgentConversation session={session} events={[]} forestEntries={entries} activeLeafId={entries.at(-1)?.id} onResolve={() => {}} />);
  });

  it("draws checkpoints and branch summaries as faint lines, not cards", () => {
    renderForest([
      forestEntry("u", null, 1, "user.message", { text: "Go", itemId: "u" }),
      forestEntry("c", "u", 2, "checkpoint", { summary: "Workers own isolated paths" }),
      forestEntry("b", "c", 3, "branch.summary", { summary: "Explored the alternate\nKept the store" }),
    ]);
    const lines = [...host.querySelectorAll("[data-forest-line]")];
    expect(lines).toHaveLength(2);
    expect(host.textContent).toContain("Workers own isolated paths");
    for (const line of lines) expect(line.className).not.toMatch(/rounded-(xl|panel|card)\b/);
    expect(host.textContent).toContain("Explored the alternate");
  });

  it("opens a long single-paragraph summary, and shows the whole text, first paragraph included", () => {
    const long = "Workers own isolated paths and every write is scoped to the worktree the policy engine granted, so a stray edit can never land in the parent checkout.";
    renderForest([
      forestEntry("u", null, 1, "user.message", { text: "Go", itemId: "u" }),
      forestEntry("c", "u", 2, "checkpoint", { summary: long }),
      forestEntry("b", "c", 3, "branch.summary", { summary: `${long}\nKept the store` }),
    ]);
    const details = [...host.querySelectorAll<HTMLDetailsElement>("details[data-forest-line]")];
    expect(details).toHaveLength(2);
    const bodies = details.map(detail => detail.querySelector("[data-forest-detail]")!.textContent);
    expect(bodies[0]).toBe(long);
    expect(bodies[1]).toBe(`${long}\nKept the store`);
    // The body is not a truncating element.
    for (const detail of details) expect(detail.querySelector("[data-forest-detail]")!.className).not.toContain("truncate");
  });

  it("shows no card for a session-start branch summary", () => {
    renderForest([
      forestEntry("root", null, 1, "branch.summary", { summary: "Session started" }),
      forestEntry("u", "root", 2, "user.message", { text: "Hello there", itemId: "u" }),
    ]);
    expect(host.textContent).toContain("Hello there");
    expect(host.textContent).not.toContain("Session started");
    expect(host.textContent).not.toContain("Branch summary");
  });
});

describe("harness subagents (issue #667)", () => {
  it.each([
    ["collabAgentToolCall", false], ["collabAgentToolCall", true],
    ["dynamicToolCall", false], ["dynamicToolCall", true],
  ] as const)("keeps a title-less %s prompt and child lifecycle inspectable (replay=%s)", async (type, durable) => {
    const started = event(1, "tool.started", {
      itemId: "child-call", status: "inProgress", title: null,
      data: {
        type,
        ...(type === "collabAgentToolCall"
          ? { prompt: "Map the login flow" }
          : { arguments: { prompt: "Map the login flow", subagent_type: "Explore" } }),
        threadId: "child", agentsStates: { child: { status: "inProgress" } },
      },
    });
    const mountProjection = async (events: AgentEvent[]) => {
      const entries = durable ? durableEntriesFrom("s", events) : undefined;
      await act(async () => root.render(<AgentConversation session={session} events={durable ? [] : events} forestEntries={entries} activeLeafId={entries?.at(-1)?.id} onResolve={() => {}} />));
    };
    await mountProjection([started]);
    expect(host.querySelectorAll("[data-activity-group]")).toHaveLength(1);
    await act(async () => buttonWith("Using 1 tool")!.click());
    await act(async () => buttonWith("Using a tool")!.click());
    expect(host.textContent).toContain("Map the login flow");
    expect(host.textContent).toContain("Running subagent");

    await mountProjection([started, event(2, "tool.completed", {
      itemId: "child-call", status: "completed", title: null,
      data: { agentsStates: { child: { status: "completed", message: "Found three call sites." } } },
    })]);
    expect(host.textContent).toContain("Map the login flow");
    expect(host.textContent).toContain("Subagent finished");
    expect(host.textContent).toContain("Found three call sites.");
    expect(host.textContent).not.toContain("Running subagent");
  });

  const subagentDone = () => event(1, "tool.completed", {
    itemId: "task-1",
    title: "Task",
    text: "Auth lives in src/auth.ts with a session cookie.",
    data: {
      name: "Task",
      input: { description: "Explore auth", prompt: "Map the login flow", subagent_type: "Explore" },
    },
  });

  async function openSubagentRow(events: AgentEvent[]) {
    mount(events);
    act(() => buttonWith("Used 1 tool")!.click());
    act(() => buttonWith("Delegated Explore auth")!.click());
  }

  it("opens into the prompt that was sent and the result that came back", async () => {
    await openSubagentRow([subagentDone()]);
    expect(host.textContent).toContain("Subagent finished");
    expect(host.textContent).toContain("Explore");
    expect(host.textContent).toContain("Map the login flow");
    expect(host.textContent).toContain("Auth lives in src/auth.ts");
  });

  it("shows the prompt while the subagent is still running", async () => {
    mount([event(1, "tool.started", {
      itemId: "task-1",
      title: "Task",
      status: "inProgress",
      data: {
        name: "Task",
        input: { description: "Explore auth", prompt: "Map the login flow", subagent_type: "Explore" },
      },
    })]);
    act(() => buttonWith("Using 1 tool")!.click());
    act(() => buttonWith("Delegating Explore auth")!.click());
    expect(host.textContent).toContain("Map the login flow");
    expect(host.textContent).toContain("the result will appear here");
  });

  it("leaves ordinary tool rows exactly as before", async () => {
    mount([event(1, "tool.completed", {
      title: "Read",
      data: { name: "Read", input: { file_path: "src/lib.rs" } },
      text: "fn a() {}\n",
    })]);
    expect(host.textContent).not.toContain("Subagent");
    expect(host.textContent).not.toContain("Asked");
  });

  it("shows a running child even when the parent tool call is completed", async () => {
    mount([event(1, "tool.completed", {
      itemId: "task-1",
      title: "Task",
      status: "completed",
      data: {
        name: "Task",
        input: { description: "Explore auth", prompt: "Map the login flow" },
        threadId: "t-child",
        agentsStates: { "t-child": { status: "inProgress" } },
      },
    })]);
    act(() => buttonWith("Used 1 tool")!.click());
    act(() => buttonWith("Delegated Explore auth")!.click());
    expect(host.textContent).toContain("Running subagent");
  });

  it("shows a failed child status instead of a green check", async () => {
    mount([event(1, "tool.completed", {
      itemId: "task-1",
      title: "Task",
      status: "completed",
      data: {
        name: "Task",
        input: { description: "Explore auth", prompt: "Map the login flow" },
        threadId: "t-child",
        agentsStates: { "t-child": { status: "failed" } },
      },
    })]);
    act(() => buttonWith("Used 1 tool")!.click());
    act(() => buttonWith("Delegated Explore auth")!.click());
    expect(host.textContent).toContain("Subagent failed");
    expect(host.textContent).not.toContain("Subagent finished");
  });
});

describe("persistent turn live state", () => {
  it("keeps one persistent tail DOM node and never duplicates ThinkingRow across turn phases", () => {
    const user = event(1, "message.completed", { role: "user", text: "Fix the bug" });
    const renderTurn = (events: AgentEvent[], working = true) => {
      act(() => {
        root.render(<AgentConversation session={session} working={working} events={events} onResolve={() => {}} />);
      });
    };

    // 1. Initial thinking gap before any item arrives.
    renderTurn([user]);
    const tail = host.querySelector("[data-turn-status]")!;
    expect(tail).not.toBeNull();
    expect(tail.getAttribute("data-turn-status")).toBe("thinking_gap");
    expect(host.querySelectorAll("[data-thinking-row]")).toHaveLength(1);

    // 2. Streaming thought: same DOM node, still exactly one ThinkingRow.
    const thoughtLive = event(2, "reasoning.started", { itemId: "r1", status: "streaming", text: "Inspecting state" });
    renderTurn([user, thoughtLive]);
    expect(host.querySelector("[data-turn-status]")).toBe(tail);
    expect(tail.getAttribute("data-turn-status")).toBe("streaming_thought");
    expect(host.querySelectorAll("[data-thinking-row]")).toHaveLength(1);

    // 3. Gap after thought settles: same DOM node, no blank frame.
    const thoughtDone = event(3, "reasoning.completed", { itemId: "r1", status: "completed", text: "Inspecting state", data: { durationMs: 1200 } });
    renderTurn([user, thoughtDone]);
    expect(host.querySelector("[data-turn-status]")).toBe(tail);
    expect(tail.getAttribute("data-turn-status")).toBe("thinking_gap");
    expect(host.querySelectorAll("[data-thinking-row]")).toHaveLength(1);

    // 4. Running tool: same DOM node switches label to Working.
    const toolLive = event(4, "tool.started", { itemId: "t1", title: "Read", status: "inProgress", data: { name: "Read", input: { file_path: "src/app.ts" } } });
    renderTurn([user, thoughtDone, toolLive]);
    expect(host.querySelector("[data-turn-status]")).toBe(tail);
    expect(tail.getAttribute("data-turn-status")).toBe("running_tool");
    expect(tail.textContent).toContain("Working");
    expect(host.querySelectorAll("[data-thinking-row]")).toHaveLength(1);

    // 5. Gap after tool completes: same DOM node returns to Thinking, open ActivityGroup stays Working.
    const toolDone = event(5, "tool.completed", {
      itemId: "t1", title: "Read", status: "completed",
      createdAt: "2026-04-12T10:00:00Z",
      data: { name: "Read", input: { file_path: "src/app.ts" }, durationMs: 1200 },
    });
    renderTurn([user, thoughtDone, toolDone]);
    expect(host.querySelector("[data-turn-status]")).toBe(tail);
    expect(tail.getAttribute("data-turn-status")).toBe("thinking_gap");
    expect(host.querySelector("[data-activity-group]")?.textContent).toContain("Working");
    expect(host.querySelector("[data-activity-group]")?.textContent).not.toContain("Worked for");

    // 6. Streaming reply: same DOM node stays mounted in quiet mark-only mode.
    const replyLive = event(6, "message.delta", { itemId: "m1", role: "assistant", status: "streaming", text: "Here is the fix." });
    renderTurn([user, thoughtDone, toolDone, replyLive]);
    expect(host.querySelector("[data-turn-status]")).toBe(tail);
    expect(tail.getAttribute("data-turn-status")).toBe("streaming_reply");
    expect(tail.textContent).toBe("");
    expect(host.querySelectorAll("[data-thinking-row]")).toHaveLength(1);

    // 7. Turn settles: tail unmounts and ActivityGroup settles to Worked for.
    const replyDone = event(7, "message.completed", { itemId: "m1", role: "assistant", status: "completed", text: "Here is the fix." });
    renderTurn([user, thoughtDone, toolDone, replyDone], false);
    expect(host.querySelector("[data-turn-status]")).toBeNull();
    expect(host.querySelector("[data-activity-group]")?.textContent).toContain("Worked for");
  });

  it("delays NowCard for silent sub-second tool calls and reveals it after 350ms", () => {
    vi.useFakeTimers();
    try {
      const readLive = event(1, "tool.started", {
        itemId: "r-fast",
        title: "Read",
        status: "inProgress",
        data: { name: "Read", input: { file_path: "src/index.ts" } },
      });
      act(() => {
        root.render(<AgentConversation session={session} working events={[readLive]} onResolve={() => {}} />);
      });
      // Immediately after starting, no 80px NowCard flashes for a silent read.
      expect(host.querySelector("[data-now-card]")).toBeNull();
      act(() => { vi.advanceTimersByTime(349); });
      expect(host.querySelector("[data-now-card]")).toBeNull();
      act(() => { vi.advanceTimersByTime(1); });
      expect(host.querySelector("[data-now-card]")).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
