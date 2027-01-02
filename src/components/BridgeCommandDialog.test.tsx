// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bridgeApi } from "../api";
import { useBridgeCommandQuestion, type BridgeCommandAgent, type BridgeCommandOverview } from "../bridgeCommand";
import { BridgeCommandDialog } from "./BridgeCommandDialog";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement, root: Root;
beforeEach(() => { container = document.createElement("div"); document.body.append(container); root = createRoot(container); });
afterEach(() => { act(() => root.unmount()); container.remove(); vi.restoreAllMocks(); });
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
const button = (text: string) => [...document.querySelectorAll("button")].find(node => node.textContent?.trim() === text)!;
const missing = (...ids: BridgeCommandAgent["id"][]): BridgeCommandAgent[] => ids.map(id => ({ id, state: "missing" }));
const overview = (agents: BridgeCommandAgent[], patch: Partial<BridgeCommandOverview> = {}): BridgeCommandOverview => ({ on: false, ask: true, unavailable: null, agents, ...patch });
const all = missing("claude", "codex", "opencode");

it("puts the focus on Yes and says who gets a file", async () => {
  act(() => root.render(<BridgeCommandDialog overview={overview(all)} onClose={() => {}} />)); await settle();
  expect(document.activeElement).toBe(button("Yes, add /bridge"));
  expect(document.body.textContent).toContain("Adds a small file to Claude Code, Codex and OpenCode.");
  expect(document.body.textContent).toContain("Type /bridge in Claude Code and OpenCode, or $bridge in Codex.");
});

it("offers $bridge when Codex is the only agent", async () => {
  act(() => root.render(<BridgeCommandDialog overview={overview(missing("codex"))} onClose={() => {}} />)); await settle();
  expect(button("Yes, add $bridge")).toBeTruthy();
  expect(document.body.textContent).not.toContain("/bridge");
});

it("shows what to type after a yes, and Codex's extra step", async () => {
  const turn = vi.spyOn(bridgeApi, "turnBridgeCommand").mockResolvedValue(overview([
    { id: "claude", state: "installed" }, { id: "codex", state: "installed" }, { id: "opencode", state: "blocked", reason: "Bridge couldn't read tui.json." },
  ], { on: true, ask: false }));
  const close = vi.fn();
  act(() => root.render(<BridgeCommandDialog overview={overview(all)} onClose={close} />)); await settle();
  act(() => button("Yes, add /bridge").click()); await settle();
  expect(turn).toHaveBeenCalledWith(true);
  const rows = [...document.querySelectorAll("li")].map(row => row.textContent);
  expect(rows[0]).toContain("/bridge");
  expect(rows[1]).toContain("$bridge");
  expect(rows[1]).toContain("Choose Trust");
  expect(rows[2]).toContain("Bridge couldn't read tui.json.");
  expect(document.querySelectorAll('[aria-label="Added"]')).toHaveLength(2);
  expect(close).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(button("Done"));
  act(() => button("Done").click());
  expect(close).toHaveBeenCalledOnce();
});

it("does not claim success when every agent refused", async () => {
  vi.spyOn(bridgeApi, "turnBridgeCommand").mockResolvedValue(overview([{ id: "claude", state: "blocked", reason: "why" }], { on: true, ask: false }));
  act(() => root.render(<BridgeCommandDialog overview={overview(missing("claude"))} onClose={() => {}} />)); await settle();
  act(() => button("Yes, add /bridge").click()); await settle();
  expect(document.body.textContent).toContain("Bridge couldn't add the command");
  expect(document.body.textContent).not.toContain("You're set");
});

it("keeps the question open with a reason when saving fails", async () => {
  vi.spyOn(bridgeApi, "turnBridgeCommand").mockRejectedValue(new Error("Move Bridge to your Applications folder first, then open it from there."));
  const close = vi.fn();
  act(() => root.render(<BridgeCommandDialog overview={overview(all)} onClose={close} />)); await settle();
  act(() => button("Yes, add /bridge").click()); await settle();
  expect(document.querySelector('[role="alert"]')?.textContent).toBeTruthy();
  expect(close).not.toHaveBeenCalled();
  expect(button("Yes, add /bridge").disabled).toBe(false);
});

it.each(["Not now", "Escape"])("saves a no on %s", async how => {
  const decline = vi.spyOn(bridgeApi, "declineBridgeCommand").mockResolvedValue();
  const turn = vi.spyOn(bridgeApi, "turnBridgeCommand");
  const close = vi.fn();
  act(() => root.render(<BridgeCommandDialog overview={overview(all)} onClose={close} />)); await settle();
  act(() => { if (how === "Escape") document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); else button(how).click(); }); await settle();
  expect(decline).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
  expect(turn).not.toHaveBeenCalled();
});

it("closes on a no that could not be saved", async () => {
  vi.spyOn(bridgeApi, "declineBridgeCommand").mockRejectedValue(new Error("disk full"));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const close = vi.fn();
  act(() => root.render(<BridgeCommandDialog overview={overview(all)} onClose={close} />)); await settle();
  act(() => button("Not now").click()); await settle();
  expect(close).toHaveBeenCalledOnce();
  expect(warn).toHaveBeenCalledOnce();
});

it("promises nothing for an agent it cannot add to", async () => {
  act(() => root.render(<BridgeCommandDialog overview={overview([{ id: "claude", state: "blocked", reason: "why" }, ...missing("codex")])} onClose={() => {}} />)); await settle();
  expect(button("Yes, add $bridge")).toBeTruthy();
  expect(document.body.textContent).not.toContain("Claude Code");
});

function Asks({ ready, children }: { ready: boolean; children?: ReactNode }) {
  const question = useBridgeCommandQuestion(ready);
  return <>{children}{question.overview && <button onClick={question.close}>asked</button>}</>;
}
const asked = () => !!button("asked");

it("waits for its turn, stays through a change of screen, and asks one time", async () => {
  vi.spyOn(bridgeApi, "bridgeCommandStatus").mockResolvedValue(overview(all));
  act(() => root.render(<Asks ready={false} />)); await settle();
  expect(asked()).toBe(false);
  act(() => root.render(<Asks ready />)); await settle();
  expect(asked()).toBe(true);
  act(() => root.render(<Asks ready={false} />)); await settle();
  expect(asked()).toBe(true);
  act(() => button("asked").click());
  act(() => root.render(<Asks ready />)); await settle();
  expect(asked()).toBe(false);
});

it("does not ask after Settings answered it", async () => {
  const status = vi.spyOn(bridgeApi, "bridgeCommandStatus").mockResolvedValue(overview(all));
  act(() => root.render(<Asks ready={false} />)); await settle();
  status.mockResolvedValue(overview(all, { on: true, ask: false }));
  act(() => root.render(<Asks ready />)); await settle();
  expect(asked()).toBe(false);
});

it.each([
  ["another dialog is open", () => <div role="dialog" />],
  ["a message is being typed", () => <textarea defaultValue="Fix the" ref={field => field?.focus()} />],
])("waits for the next time when %s", async (_, Busy) => {
  vi.spyOn(bridgeApi, "bridgeCommandStatus").mockResolvedValue(overview(all));
  act(() => root.render(<Asks ready><Busy /></Asks>)); await settle();
  expect(asked()).toBe(false);
  act(() => root.render(<Asks ready={false} />)); await settle();
  act(() => root.render(<Asks ready><div role="dialog" style={{ visibility: "hidden" }} /><textarea ref={field => field?.focus()} /></Asks>)); await settle();
  expect(asked()).toBe(true);
});

it.each([["it was answered", overview(all, { ask: false })], ["there is no desktop app", null]])("does not ask when %s", async (_, status) => {
  vi.spyOn(bridgeApi, "bridgeCommandStatus").mockResolvedValue(status);
  act(() => root.render(<Asks ready />)); await settle();
  expect(asked()).toBe(false);
});
