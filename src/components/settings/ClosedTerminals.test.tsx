// @vitest-environment jsdom
// Contract: testing/feat-terminal-history.md F10.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bridgeApi } from "../../api";
import { mockResetTerminals, mockSeedTerminal } from "../../terminal/mock";
import type { TerminalRecord } from "../../terminal/types";
import { ClosedTerminals } from "./ClosedTerminals";

const record = (terminalId: string, overrides: Partial<TerminalRecord> = {}): TerminalRecord => ({
  workspaceId: "w", terminalId, generation: terminalId, title: "Shell", cwd: "/Users/me/repo", agentId: null, status: "closed",
  rows: 24, cols: 80, createdAt: "2026-12-01T00:00:00Z", closedAt: "2026-12-02T00:00:00Z", exitCode: null, historyTruncated: false, ...overrides,
});

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mockResetTerminals();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); mockResetTerminals(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const render = async (query = "", onOpenTerminal = vi.fn()) => {
  await act(async () => { root.render(<ClosedTerminals query={query} onOpenTerminal={onOpenTerminal} />); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  return onOpenTerminal;
};
const items = () => [...host.querySelectorAll<HTMLElement>("[data-closed-terminal]")];
const buttonNamed = (label: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find(b => (b.getAttribute("aria-label") ?? b.textContent ?? "").trim() === label);
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });

it("F10 lists closed terminals newest first, opens one and deletes one", async () => {
  mockSeedTerminal(record("old", { command: "npm test", closedAt: "2026-12-01T00:00:00Z" }));
  mockSeedTerminal(record("new", { command: "cargo test", closedAt: "2026-12-09T00:00:00Z" }));
  mockSeedTerminal(record("live", { status: "running", command: "bun run dev" }));
  const open = await render();
  expect(items().map(item => item.dataset.closedTerminal)).toEqual(["new", "old"]);
  expect(items()[0].textContent).toContain("cargo test");
  expect([...host.querySelectorAll("h3")].map(day => day.textContent)).toHaveLength(2);
  await act(async () => { buttonNamed("Open cargo test")!.click(); });
  expect(open).toHaveBeenCalledWith("w", "new");
  const remove = vi.spyOn(bridgeApi, "deleteTerminalHistory");
  await act(async () => { buttonNamed("Delete npm test")!.click(); });
  await settle();
  expect(remove).toHaveBeenCalledWith("w", "old");
  expect(items().map(item => item.dataset.closedTerminal)).toEqual(["new"]);
});

it("F10 Delete all asks first, then removes every closed terminal", async () => {
  mockSeedTerminal(record("a", { command: "a" }));
  mockSeedTerminal(record("b", { command: "b" }));
  mockSeedTerminal(record("live", { status: "running" }));
  await render();
  const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
  await act(async () => { buttonNamed("Delete all")!.click(); });
  expect(items()).toHaveLength(2);
  await act(async () => { buttonNamed("Delete all")!.click(); });
  await settle();
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(items()).toHaveLength(0);
  expect(host.textContent).toContain("No closed terminals.");
  expect((await bridgeApi.listTerminalHistory()).map(r => r.terminalId)).toEqual(["live"]);
});

it("F10 filters by the page search and says so when nothing matches", async () => {
  mockSeedTerminal(record("a", { command: "cargo test" }));
  await render("nothing");
  expect(host.textContent).toContain("No closed terminals match your search.");
  await render("cargo");
  expect(items()).toHaveLength(1);
});

it("draws 25 terminals, then more as the end comes near", async () => {
  let nearEnd: (() => void) | undefined;
  vi.stubGlobal("IntersectionObserver", class {
    constructor(private readonly callback: IntersectionObserverCallback) {}
    observe(target: Element) { nearEnd = () => this.callback([{ isIntersecting: true, target } as IntersectionObserverEntry], this as unknown as IntersectionObserver); }
    unobserve() { nearEnd = undefined; }
    disconnect() { nearEnd = undefined; }
  });
  for (let i = 0; i < 40; i += 1) mockSeedTerminal(record(`t${i}`, { command: `run ${i}` }));
  await render();
  expect(items()).toHaveLength(25);
  await act(async () => { nearEnd!(); });
  expect(items()).toHaveLength(40);
  expect(host.querySelector("[data-reveal-more]")).toBeNull();
});
