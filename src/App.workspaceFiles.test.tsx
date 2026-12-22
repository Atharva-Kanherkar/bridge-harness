// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "./App";
import { bridgeApi } from "./api";
import type { BridgeState, SessionChangesResult, SessionEntry, SessionHistoryPage } from "./types";

type Chat = BridgeState["sessions"][number];

let container: HTMLDivElement;
let root: Root;
let state: BridgeState;
let stateChanged: () => Promise<void>;
/** What each folder holds now, and the chats the core was asked to list. */
let folders: Record<string, string[]>;
let scans: string[];
let hold: boolean;
let held: Array<() => void>;
let failNext: boolean;

const chat = (id: string, workspaceId: string): Chat => ({
  id, workspaceId, harness: "claude", kind: "chat", label: id, title: id, status: "ready", metricSource: "provider",
  restorationMode: "fresh", continuationFidelity: "native",
} as Chat);
const workspace = (id: string, path: string) => ({ id, projectId: "p", city: "Oslo", title: id, branch: "main", path, status: "ready", dirtyFiles: 0, additions: 0, deletions: 0 }) as unknown as BridgeState["workspaces"][number];
const settle = (ms = 40) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });

function historyPage(id: string): SessionHistoryPage {
  const entry = {
    id: `${id}-1`, sessionId: id, parentEntryId: null, sequence: 1, semanticSchemaVersion: 1, kind: "user.message",
    payload: { role: "user", text: `${id} asks about @src/kept.ts today` }, providerEventId: null, contextVisibility: "eligible", tokenEstimate: null, createdAt: "2026-12-01T00:00:00Z",
  } as SessionEntry;
  const head = { sessionId: id, activeEntryId: entry.id, nativeProviderSessionId: null, restorationMode: "fresh", resumeEligibility: "fresh", latestCheckpointEntryId: null, updatedAt: "now" } as SessionHistoryPage["head"];
  return { sessionId: id, head, revision: "r", entries: [entry], olderCursor: null, trimmedPayloads: 0 };
}

beforeEach(async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  HTMLElement.prototype.scrollIntoView = vi.fn();
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); }, removeItem: (key: string) => { store.delete(key); }, clear: () => store.clear() },
  });
  state = {
    projects: [{ id: "p", name: "Demo", path: "/repo" } as BridgeState["projects"][number]],
    workspaces: [workspace("main", "/repo"), workspace("tree", "/worktree")],
    sessions: [chat("Alpha", "main"), chat("Beta", "main"), chat("Gamma", "tree")],
    events: [],
  };
  folders = { "/repo": ["src/kept.ts", "src/old.ts"], "/worktree": ["src/worktree.ts"] };
  scans = [];
  hold = false;
  held = [];
  failNext = false;
  vi.spyOn(bridgeApi, "state").mockImplementation(async () => state);
  const handlers = new Set<(scope?: "sessions" | "config") => void>();
  vi.spyOn(bridgeApi, "onStateChanged").mockImplementation(async handler => {
    handlers.add(handler);
    return () => { handlers.delete(handler); };
  });
  stateChanged = async () => { await act(async () => handlers.forEach(handler => handler("sessions"))); await settle(); };
  vi.spyOn(bridgeApi, "sessionForestDigests").mockImplementation(async id => ({ digest: id, historyDigest: id }));
  vi.spyOn(bridgeApi, "sessionHistory").mockImplementation(async id => historyPage(id));
  vi.spyOn(bridgeApi, "sessionForest").mockRejectedValue(new Error("details are not under test"));
  vi.spyOn(bridgeApi, "pendingWorkerAdoptions").mockResolvedValue([]);
  vi.spyOn(bridgeApi, "sessionChanges").mockResolvedValue({ available: false, unavailableReason: "no_turns", turns: 0, additions: 0, deletions: 0 } as SessionChangesResult);
  vi.spyOn(bridgeApi, "listWorkspaceFiles").mockImplementation(id => {
    scans.push(id);
    if (failNext) { failNext = false; return Promise.reject(new Error("offline")); }
    const inWorktree = state.sessions.find(session => session.id === id)?.workspaceId === "tree";
    const files = [...folders[inWorktree ? "/worktree" : "/repo"]];
    return hold ? new Promise(resolve => { held.push(() => resolve(files)); }) : Promise.resolve(files);
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<App />));
  await settle();
  const recommended = [...container.querySelectorAll("button")].find(button => button.textContent === "Use recommended defaults");
  if (recommended) { await act(async () => recommended.click()); await settle(); }
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

const row = (name: string) => [...container.querySelectorAll<HTMLButtonElement>("button[data-tip]")].find(button => (button.dataset.tip ?? "").startsWith(`${name} —`))!;
const open = async (name: string) => { await act(async () => row(name).click()); };
const type = async (text: string, textarea = container.querySelector<HTMLTextAreaElement>("textarea")!) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, text);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const suggested = () => [...container.querySelectorAll<HTMLElement>('#file-mention-listbox [role="option"]')].map(option => option.dataset.tip);
const fileLink = () => container.querySelector('button[aria-label="Open src/kept.ts in Files"]');
const side = () => document.body.querySelector<HTMLElement>('div[role="dialog"][aria-label="Aside with Claude"]');
const typeInSide = (text: string) => type(text, side()!.querySelector<HTMLTextAreaElement>("textarea")!);
const suggestedInSide = () => [...side()!.querySelectorAll<HTMLElement>('#aside-file-mention-listbox [role="option"]')].map(option => option.dataset.tip);
/** Ask Alpha's side question, answered by a chat in the other worktree. */
const openSide = async () => {
  vi.spyOn(bridgeApi, "submitInput").mockResolvedValue({ disposition: "startedNewTurn", interceptions: [] });
  vi.spyOn(bridgeApi, "createAsideChat").mockImplementation(async sourceSessionId => {
    state = { ...state, sessions: [...state.sessions, { ...chat("Side", "tree"), kind: "direct" }] };
    return { state, sourceSessionId, sessionId: "Side", handoffStatus: "carried", fidelity: "projected_at_boundary" };
  });
  await type("/btw is it sound?");
  await act(async () => { container.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  await settle();
};
const land = async () => { const waiting = held; held = []; await act(async () => waiting.forEach(resolve => resolve())); await settle(); };

it("offers a folder's files at once in the next chat there, from one scan", async () => {
  await open("Alpha");
  await settle();
  expect(fileLink()).not.toBeNull();
  hold = true;
  for (const name of ["Beta", "Alpha", "Beta"]) {
    await open(name);
    expect(container.textContent).toContain(`${name} asks about`);
    // The file name in the transcript is a link on the commit that draws it.
    expect(fileLink()).not.toBeNull();
  }
  expect(scans).toEqual(["Alpha"]);
  await type("@");
  expect(suggested()).toEqual(["src/old.ts", "src/kept.ts"]);
});

it("never offers another worktree's files, whichever reply lands last", async () => {
  hold = true;
  await open("Alpha");
  await settle();
  await open("Gamma");
  await settle();
  await type("@");
  expect(scans).toEqual(["Alpha", "Gamma"]);
  const [alpha, gamma] = held;
  await act(async () => alpha());
  await settle();
  expect(suggested()).toEqual([]);
  await act(async () => gamma());
  await settle();
  expect(suggested()).toEqual(["src/worktree.ts"]);
});

it("picks up a rename once the folder's Git status moves", async () => {
  await open("Alpha");
  await settle();
  folders["/repo"] = ["src/kept.ts", "src/new.ts"];
  state = { ...state, workspaces: state.workspaces.map(item => item.id === "main" ? { ...item, dirtyFiles: 2 } : item) };
  await stateChanged();
  expect(scans).toEqual(["Alpha", "Alpha"]);
  await type("@");
  expect(suggested()).toEqual(["src/new.ts", "src/kept.ts"]);
});

it("tries a failed scan again when a file is asked for", async () => {
  failNext = true;
  await open("Alpha");
  await settle();
  expect(fileLink()).toBeNull();
  await type("@");
  await settle();
  expect(suggested()).toEqual(["src/old.ts", "src/kept.ts"]);
  expect(scans).toEqual(["Alpha", "Alpha"]);
});

it("forgets a folder once its workspace is removed", async () => {
  await open("Gamma");
  await settle();
  await open("Alpha");
  await settle();
  const all = state;
  state = { ...state, workspaces: [state.workspaces[0]], sessions: state.sessions.slice(0, 2) };
  await stateChanged();
  state = all;
  await stateChanged();
  hold = true;
  await open("Gamma");
  await settle();
  await type("@");
  expect(suggested()).toEqual([]);
  await land();
  expect(suggested()).toEqual(["src/worktree.ts"]);
  expect(scans).toEqual(["Gamma", "Alpha", "Gamma"]);
});

it("shows a file made in a side chat's worktree when it is mentioned there", async () => {
  await open("Alpha");
  await settle();
  await openSide();
  expect(scans).toEqual(["Alpha", "Side"]);
  folders["/worktree"] = ["src/made.ts", "src/worktree.ts"];
  const now = Date.now;
  vi.spyOn(Date, "now").mockImplementation(() => now() + 6_000);
  await typeInSide("@");
  await settle();
  expect(suggestedInSide()).toEqual(["src/made.ts", "src/worktree.ts"]);
  expect(scans).toEqual(["Alpha", "Side", "Side"]);
});

it("tries a side chat's failed scan again when a file is mentioned there", async () => {
  await open("Alpha");
  await settle();
  failNext = true;
  await openSide();
  expect(scans).toEqual(["Alpha", "Side"]);
  await typeInSide("@");
  await settle();
  expect(suggestedInSide()).toEqual(["src/worktree.ts"]);
  expect(scans).toEqual(["Alpha", "Side", "Side"]);
});

it("lists a side chat's folder again when its turn ends", async () => {
  await open("Alpha");
  await settle();
  await openSide();
  const turn = async (activeTurnId: string | null) => {
    state = { ...state, sessions: state.sessions.map(session => session.id === "Side" ? { ...session, activeTurnId } : session) };
    await stateChanged();
  };
  await turn("t1");
  const before = scans.length;
  await turn(null);
  expect(scans.slice(before)).toEqual(["Side"]);
});
