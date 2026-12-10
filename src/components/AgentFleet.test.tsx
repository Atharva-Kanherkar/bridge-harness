// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Workspace } from "../types";
import { AgentFleet } from "./AgentFleet";
import { chooseOption, openSelect } from "../testing/select";

vi.mock("./TerminalWorkspace", () => ({ TerminalWorkspace: ({ workspaceId, focusRequest }: { workspaceId: string; focusRequest?: { terminalId: string; nonce: number } | null }) => <div data-workspace={workspaceId} data-focus={focusRequest ? `${focusRequest.terminalId}:${focusRequest.nonce}` : ""} /> }));
const workspaces = [{ id: "one", title: "Bridge", branch: "main" }, { id: "two", title: "Bridge worktree", branch: "feature" }] as Workspace[];
let host: HTMLDivElement;
let root: Root;
beforeEach(() => { const store = new Map<string, string>(); vi.stubGlobal("localStorage", { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => store.set(key, value) }); (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });
it("opens the selected checkout and restores workspace selection", async () => {
  act(() => root.render(<AgentFleet workspaces={workspaces} initialWorkspaceId="two" onOpenProjects={vi.fn()} onError={vi.fn()} />));
  expect(host.querySelector("[data-workspace]")?.getAttribute("data-workspace")).toBe("two");
  await chooseOption(host.querySelector<HTMLElement>('[aria-label="Agent Fleet workspace"]')!, "one");
  expect(host.querySelector("[data-workspace]")?.getAttribute("data-workspace")).toBe("one");
  expect(localStorage.getItem("bridge.agent-fleet.workspace")).toBe("one");
});
it("repairs a selection whose workspace was removed", () => {
  localStorage.setItem("bridge.agent-fleet.workspace", "deleted");
  act(() => root.render(<AgentFleet workspaces={workspaces} onOpenProjects={vi.fn()} onError={vi.fn()} />));
  expect(host.querySelector("[data-workspace]")?.getAttribute("data-workspace")).toBe("one");
});
it("opens Projects when no checkout is connected", () => {
  const open = vi.fn();
  act(() => root.render(<AgentFleet workspaces={[]} onOpenProjects={open} onError={vi.fn()} />));
  act(() => [...host.querySelectorAll("button")].find(button => button.textContent?.includes("Projects"))!.click());
  expect(open).toHaveBeenCalledOnce();
  expect(host.querySelector("[data-workspace]")).toBeNull();
});
it("lists checkouts by title and shows the branch once, on the right", async () => {
  act(() => root.render(<AgentFleet workspaces={workspaces} initialWorkspaceId="two" onOpenProjects={vi.fn()} onError={vi.fn()} />));
  const list = await openSelect(host.querySelector<HTMLElement>('[aria-label="Agent Fleet workspace"]')!);
  expect([...list!.querySelectorAll("[role=option]")].map(o => o.textContent)).toEqual(["Bridge", "Bridge worktree"]);
  expect(host.textContent).toContain("feature");
});
it("F5 switches to the workspace of a terminal another surface asked to show", () => {
  act(() => root.render(<AgentFleet workspaces={workspaces} initialWorkspaceId="one" onOpenProjects={vi.fn()} onError={vi.fn()} />));
  expect(host.querySelector("[data-workspace]")?.getAttribute("data-focus")).toBe("");
  act(() => root.render(<AgentFleet workspaces={workspaces} initialWorkspaceId="one" focus={{ workspaceId: "two", terminalId: "t3", nonce: 1 }} onOpenProjects={vi.fn()} onError={vi.fn()} />));
  const shown = host.querySelector("[data-workspace]")!;
  expect(shown.getAttribute("data-workspace")).toBe("two");
  expect(shown.getAttribute("data-focus")).toBe("t3:1");
});
