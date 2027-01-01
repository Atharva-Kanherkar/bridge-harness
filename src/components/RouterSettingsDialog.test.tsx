// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { bridgeApi } from "../api";
import { RouterSettingsDialog } from "./RouterSettingsDialog";

afterEach(() => { document.body.innerHTML = ""; });

it("offers what still works while routing learning is paused, and saves it without changing the mode", async () => {
  const before = await bridgeApi.routerPreferences("demo-1");
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => { root.render(<RouterSettingsDialog open workspaceId="demo-1" adapters={[]} onClose={() => undefined} onError={error => { throw new Error(error); }} />); });
  const text = document.body.textContent ?? "";
  for (const kept of ["Agent selection", "Pin harness", "Pin model", "Exclude harnesses", "Exclude models", "Role model profiles"]) expect(text).toContain(kept);
  for (const paused of ["Learning router", "Shadow", "Minimum pass probability", "Adaptive learning", "Run learning now", "Codex Scheduled"]) expect(text).not.toContain(paused);
  await act(async () => { [...document.querySelectorAll("button")].find(button => button.textContent === "Save")!.click(); });
  expect((await bridgeApi.routerPreferences("demo-1")).mode).toBe(before.mode);
  await act(async () => root.unmount());
});
