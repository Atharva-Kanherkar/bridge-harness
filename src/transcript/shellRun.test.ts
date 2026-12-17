import { describe, expect, it } from "vitest";
import type { ConversationItem } from "./item";
import { folderName, isShellRunItem, shellCommand, shellDuration, shellRunView } from "./shellRun";

// Contract: testing/feat-composer-shell-mode.md.

const row = (overrides: Partial<ConversationItem> = {}): ConversationItem => ({
  key: "shell-1", itemId: "shell-1", type: "activity", eventId: 1, sequence: 1, turn: 0, text: "",
  status: "inProgress", data: { type: "commandExecution", command: "git status", origin: "person", phase: "running" },
  ...overrides,
});

describe("isShellRunItem", () => {
  it("is true only for activity rows the person ran", () => {
    expect(isShellRunItem(row())).toBe(true);
    expect(isShellRunItem(row({ data: { type: "commandExecution", command: "ls" } }))).toBe(false);
    expect(isShellRunItem(row({ type: "message", role: "user" }))).toBe(false);
  });
});

describe("shellCommand", () => {
  it("reads the command after a leading !", () => {
    expect(shellCommand("!git status")).toBe("git status");
    expect(shellCommand("  !  ls -la  ")).toBe("ls -la");
  });

  it("is empty for a bare ! and null for a message", () => {
    expect(shellCommand("!")).toBe("");
    expect(shellCommand("! ")).toBe("");
    expect(shellCommand("run git status!")).toBeNull();
    expect(shellCommand("")).toBeNull();
  });
});

describe("shellRunView", () => {
  it("is running until the completed event lands, with streamed output", () => {
    const view = shellRunView(row({ text: "On branch main\n" }));
    expect(view).toMatchObject({ state: "running", command: "git status", output: "On branch main\n", itemId: "shell-1" });
  });

  it("reads a finished run's exit code, duration and output", () => {
    const view = shellRunView(row({ status: "completed", text: "partial", data: { command: "ls", origin: "person", phase: "completed", exitCode: 0, durationMs: 420, aggregatedOutput: "a\nb\n", truncated: true } }));
    expect(view).toMatchObject({ state: "succeeded", exitCode: 0, durationMs: 420, output: "a\nb\n", truncated: true });
  });

  it("tells failed, stopped and timed-out runs apart", () => {
    const done = (data: Record<string, unknown>) => shellRunView(row({ status: "failed", data: { command: "x", origin: "person", phase: "completed", ...data } })).state;
    expect(done({ exitCode: 2 })).toBe("failed");
    expect(done({ exitCode: null, stopped: true })).toBe("stopped");
    expect(done({ exitCode: null, timedOut: true })).toBe("timed-out");
  });
});

describe("helpers", () => {
  it("formats durations the way a prompt does", () => {
    expect(shellDuration(420)).toBe("0.4s");
    expect(shellDuration(12_400)).toBe("12s");
    expect(shellDuration(125_000)).toBe("2m 05s");
  });

  it("names a folder by its last part", () => {
    expect(folderName("/Users/me/projects/harness/")).toBe("harness");
    expect(folderName(undefined)).toBeUndefined();
    expect(folderName("/")).toBeUndefined();
  });
});
