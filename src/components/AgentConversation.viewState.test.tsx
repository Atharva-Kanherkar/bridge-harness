// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MotionGlobalConfig } from "framer-motion";
import { afterEach, beforeEach, expect, it } from "vitest";
import { AgentConversation } from "./AgentConversation";
import { asWireKind } from "../transcript/wire";
import type { AgentEvent, Session } from "../types";

// A reader's choices in one chat survive a switch to another and back: the
// groups they opened stay open, the ones they closed stay closed, and a chat
// they never touched shows its defaults.

const chat = (id: string): Session => ({
  id, workspaceId: "w", harness: "codex", label: "Orchestrator", status: "idle",
  startedAt: "now", endedAt: null, contextPercent: null, usagePercent: null,
  metricSource: "reported", model: "gpt-5.6-luna", restorationMode: "fresh",
  continuationFidelity: "native", kind: "orchestrator",
} as Session);

const fileChange = (sessionId: string): AgentEvent => ({
  id: 1, sessionId, sequence: 1, protocolVersion: 1, kind: asWireKind("file_change.completed"), itemId: "i-1",
  role: null, status: "completed", title: "lib.rs", text: null,
  data: { path: "src/lib.rs", additions: 1, deletions: 1, patch: "@@ -1,1 +1,1 @@\n-let a = 1;\n+let a = 2;" },
  providerMeta: {}, createdAt: "now",
});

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

const show = (id: string) => act(() => {
  root.render(<AgentConversation session={chat(id)} events={[fileChange(id)]} onResolve={() => {}} />);
});
const toggle = () => host.querySelector<HTMLButtonElement>("[data-activity-group] > button")!;

it("keeps a group the reader opened open after a switch away and back", () => {
  show("a");
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
  act(() => toggle().click());
  expect(toggle().getAttribute("aria-expanded")).toBe("true");
  // Another chat with the same rows starts from its own defaults.
  show("b");
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
  show("a");
  expect(toggle().getAttribute("aria-expanded")).toBe("true");
});

it("keeps a group the reader closed closed, and forgets nothing for an untouched chat", () => {
  show("a");
  act(() => toggle().click());
  act(() => toggle().click());
  show("b");
  act(() => toggle().click());
  show("a");
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
  show("b");
  expect(toggle().getAttribute("aria-expanded")).toBe("true");
});

it("restores a group after the transcript unmounted entirely", () => {
  show("a");
  act(() => toggle().click());
  act(() => root.unmount());
  root = createRoot(host);
  show("a");
  expect(toggle().getAttribute("aria-expanded")).toBe("true");
});
