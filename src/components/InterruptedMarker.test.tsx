// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MotionGlobalConfig } from "framer-motion";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentConversation } from "./AgentConversation";
import { CONTINUATION_TEXT, INTERRUPTED_EXPLANATION, appendContinuation, continuesInComposer, isInterrupted } from "./InterruptedMarker";
import { asWireKind } from "../transcript/wire";
import type { AgentEvent, Session } from "../types";

// A chat Bridge closed mid-turn: the transcript says so in words it can stand
// behind, and Continue only ever fills the composer.

const cutOff: Session = { id: "s", workspaceId: "w", harness: "claude", label: "Chat", status: "stopped", stopReason: "interrupted", startedAt: "now", endedAt: "now", contextPercent: null, usagePercent: null, metricSource: "reported", model: "fable", restorationMode: "native", continuationFidelity: "native", kind: "orchestrator" };
const said = (id: number, role: "user" | "assistant", text: string): AgentEvent => ({ id, sessionId: "s", sequence: id, protocolVersion: 1, kind: asWireKind("message.completed"), itemId: `m${id}`, role, status: "completed", title: null, text, data: {}, providerMeta: {}, createdAt: "now" });
const events = [said(1, "user", "Write the migration."), said(2, "assistant", "Adding the table first.")];

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  MotionGlobalConfig.skipAnimations = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  MotionGlobalConfig.skipAnimations = false;
});

const marker = () => host.querySelector<HTMLElement>("[data-interrupted-marker]");
const continueButton = () => [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Continue");

async function render(session: Session, props: Partial<Parameters<typeof AgentConversation>[0]> = {}) {
  await act(async () => root.render(<AgentConversation session={session} events={events} onResolve={() => undefined} {...props}/>));
}

describe("isInterrupted", () => {
  it("is true only for a stopped chat whose reason is interrupted", () => {
    expect(isInterrupted(cutOff)).toBe(true);
    expect(isInterrupted({ ...cutOff, stopReason: null })).toBe(false);
    expect(isInterrupted({ ...cutOff, stopReason: undefined })).toBe(false);
    expect(isInterrupted({ ...cutOff, status: "working" })).toBe(false);
    expect(isInterrupted(undefined)).toBe(false);
  });
});

describe("continuesInComposer", () => {
  it("offers Continue only where the main composer is: not on a worker or a harness subagent", () => {
    expect(continuesInComposer({ parentSessionId: undefined, kind: "orchestrator" })).toBe(true);
    expect(continuesInComposer({ parentSessionId: "parent", kind: "imported" })).toBe(true);
    expect(continuesInComposer({ parentSessionId: "parent", kind: "worker" })).toBe(false);
    expect(continuesInComposer({ parentSessionId: "parent", kind: "orchestrator" })).toBe(false);
    expect(continuesInComposer({ parentSessionId: undefined, kind: "harness_subagent" })).toBe(false);
  });
});

describe("appendContinuation", () => {
  it("fills an empty composer with the note as it is", () => {
    expect(appendContinuation("")).toBe(CONTINUATION_TEXT);
    expect(appendContinuation("  \n")).toBe(CONTINUATION_TEXT);
  });

  it("keeps a draft's words, trims only its trailing blank space, and adds the note on a new line below it", () => {
    expect(appendContinuation("Also rename the table.")).toBe(`Also rename the table.\n${CONTINUATION_TEXT}`);
    expect(appendContinuation("Also rename the table.\n\n")).toBe(`Also rename the table.\n${CONTINUATION_TEXT}`);
  });

  it("adds nothing when the note is already there", () => {
    const once = appendContinuation("Draft");
    expect(appendContinuation(once)).toBe(once);
  });
});

describe("the cut-off marker", () => {
  it("says Bridge closed before the last turn finished and files may be half-written, without claiming a crash", async () => {
    await render(cutOff, { onContinue: vi.fn() });
    const shown = marker();
    expect(shown).toBeTruthy();
    expect(shown!.textContent).toContain(INTERRUPTED_EXPLANATION);
    // True of a chat that was working and of one that was waiting.
    expect(shown!.textContent).toMatch(/Bridge closed before this chat's last turn finished/);
    expect(shown!.textContent).not.toMatch(/was working/);
    expect(shown!.textContent).toMatch(/may be half-written/);
    expect(shown!.textContent).not.toMatch(/crash/i);
    // A status, not an alert: it describes the past, nothing is going wrong now.
    expect(shown!.getAttribute("role")).toBe("status");
    // After the last row of the transcript.
    expect(host.textContent!.indexOf("Adding the table first.")).toBeLessThan(host.textContent!.indexOf(INTERRUPTED_EXPLANATION));
  });

  it("offers Continue as a real, focusable button that calls back and sends nothing itself", async () => {
    const onContinue = vi.fn();
    await render(cutOff, { onContinue });
    const button = continueButton();
    expect(button).toBeTruthy();
    expect(button!.tagName).toBe("BUTTON");
    expect(button!.disabled).toBe(false);
    // In the tab order: a native button with no negative tabindex.
    expect(button!.tabIndex).toBe(0);
    await act(async () => button!.click());
    expect(onContinue).toHaveBeenCalledTimes(1);
    expect(onContinue).toHaveBeenCalledWith();
  });

  it("is absent for a chat a person stopped, an idle chat, and a chat that is working again", async () => {
    await render({ ...cutOff, stopReason: null }, { onContinue: vi.fn() });
    expect(marker()).toBeNull();
    await render({ ...cutOff, status: "idle", stopReason: null }, { onContinue: vi.fn() });
    expect(marker()).toBeNull();
    await render(cutOff, { onContinue: vi.fn(), working: true });
    expect(marker()).toBeNull();
  });

  it("shows on a cut-off chat with no rows yet, in place of the new-chat greeting", async () => {
    await act(async () => root.render(<AgentConversation session={cutOff} events={[]} forestEntries={[]} onResolve={() => undefined} onContinue={vi.fn()}/>));
    expect(marker()).toBeTruthy();
    expect(continueButton()).toBeTruthy();
  });

  it("still explains itself in a read-only transcript and a preview, without a Continue", async () => {
    await render(cutOff, { onContinue: vi.fn(), readOnly: true });
    expect(marker()).toBeTruthy();
    expect(continueButton()).toBeUndefined();
    await render(cutOff, { onContinue: vi.fn(), preview: true });
    expect(marker()).toBeTruthy();
    expect(continueButton()).toBeUndefined();
  });
});
