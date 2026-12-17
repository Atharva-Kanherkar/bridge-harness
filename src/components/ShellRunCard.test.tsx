// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ShellRunCard } from "./ShellRunCard";
import type { ConversationItem } from "../transcript/item";

// Contract: testing/feat-composer-shell-mode.md §Transcript.

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  act(() => { root = createRoot(container); });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const run = (overrides: Partial<ConversationItem> = {}, data: Record<string, unknown> = {}): ConversationItem => ({
  key: "shell-1", itemId: "shell-1", type: "activity", eventId: 1, sequence: 1, turn: 0, text: "", status: "inProgress",
  ...overrides,
  data: { type: "commandExecution", command: "git status", origin: "person", phase: "running", ...data },
});

const card = () => container.querySelector<HTMLElement>("[data-shell-run]")!;
const stopButton = () => container.querySelector<HTMLButtonElement>('button[aria-label="Stop command"]');

describe("ShellRunCard", () => {
  it("shows a running command with Stop, and Stop names the run", async () => {
    const onStop = vi.fn().mockResolvedValue({ stopped: true });
    act(() => root.render(<ShellRunCard item={run({ text: "On branch main\n" })} onStop={onStop}/>));
    expect(card().dataset.shellRun).toBe("running");
    expect(card().textContent).toContain("$ git status");
    expect(card().querySelector('[role="status"][aria-label="Command running"]')).not.toBeNull();
    expect(card().querySelector("[data-shell-output]")?.textContent).toBe("On branch main");
    expect(card().querySelector("[data-shell-exit]")).toBeNull();
    await act(async () => { stopButton()!.click(); });
    expect(onStop).toHaveBeenCalledWith("shell-1");
  });

  it("has no Stop without a handler", () => {
    act(() => root.render(<ShellRunCard item={run()}/>));
    expect(stopButton()).toBeNull();
  });

  it("shows a finished run's exit code, duration and output", () => {
    act(() => root.render(<ShellRunCard item={run({ status: "completed" }, { phase: "completed", exitCode: 0, durationMs: 420, aggregatedOutput: "clean\n" })}/>));
    expect(card().dataset.shellRun).toBe("succeeded");
    expect(card().querySelector("[data-shell-exit]")?.textContent).toBe("exit 0");
    expect(card().textContent).toContain("0.4s");
    expect(card().querySelector("[data-shell-output]")?.textContent).toBe("clean");
    expect(stopButton()).toBeNull();
  });

  it("reads failed, stopped and timed-out runs as such", () => {
    act(() => root.render(<ShellRunCard item={run({ status: "failed" }, { phase: "completed", exitCode: 2, aggregatedOutput: "ls: nope\n" })}/>));
    expect(card().dataset.shellRun).toBe("failed");
    expect(card().querySelector("[data-shell-exit]")?.textContent).toBe("exit 2");
    act(() => root.render(<ShellRunCard item={run({ status: "failed" }, { phase: "completed", exitCode: null, stopped: true, aggregatedOutput: "" })}/>));
    expect(card().dataset.shellRun).toBe("stopped");
    expect(card().querySelector("[data-shell-ended]")?.textContent).toBe("Stopped");
    expect(card().textContent).toContain("No output");
    act(() => root.render(<ShellRunCard item={run({ status: "failed" }, { phase: "completed", exitCode: null, timedOut: true })}/>));
    expect(card().querySelector("[data-shell-ended]")?.textContent).toBe("Timed out after 10 minutes");
  });

  it("says when earlier output was not kept", () => {
    act(() => root.render(<ShellRunCard item={run({ status: "completed" }, { phase: "completed", exitCode: 0, aggregatedOutput: "tail\n", truncated: true })}/>));
    expect(card().querySelector("[data-shell-output]")?.textContent).toContain("Earlier output was not kept.");
  });
});
