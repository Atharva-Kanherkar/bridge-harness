// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bridgeApi } from "../../api";
import { BenchProofSetting } from "./BenchProofSetting";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement, root: Root;
const prefs = (on?: boolean) => ({ revision: 1, values: on === undefined ? {} : { benchProof: on } });
beforeEach(() => { container = document.createElement("div"); document.body.append(container); root = createRoot(container); });
afterEach(() => { act(() => root.unmount()); container.remove(); vi.restoreAllMocks(); });
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
const toggle = () => container.querySelector<HTMLButtonElement>('[aria-label="Search for counterexamples"]')!;

it("is off by default, says what it costs, and saves the choice", async () => {
  vi.spyOn(bridgeApi, "getAppPreferences").mockResolvedValue(prefs());
  const save = vi.spyOn(bridgeApi, "saveAppPreferences").mockImplementation(async values => ({ revision: 2, values }));
  act(() => root.render(<BenchProofSetting />)); await settle();
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  expect(container.textContent).toContain("costs more");
  expect(container.textContent).not.toMatch(/\bproved\b|\bverified\b|guarantee/i);
  act(() => toggle().click()); await settle();
  expect(save).toHaveBeenLastCalledWith({ benchProof: true });
  expect(toggle().getAttribute("aria-checked")).toBe("true");
  act(() => toggle().click()); await settle();
  expect(save).toHaveBeenLastCalledWith({ benchProof: false });
});

it("stays off and says so when it cannot be saved", async () => {
  vi.spyOn(bridgeApi, "getAppPreferences").mockResolvedValue(prefs(false));
  vi.spyOn(bridgeApi, "saveAppPreferences").mockRejectedValue(new Error("disk full"));
  act(() => root.render(<BenchProofSetting />)); await settle();
  act(() => toggle().click()); await settle();
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  expect(container.querySelector('[role="alert"]')).not.toBeNull();
});
