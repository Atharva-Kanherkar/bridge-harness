// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { Dialog, DialogPopup } from "./dialog";

let host: HTMLDivElement, root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

const classes = (slot: string) => [...(document.querySelector(`[data-slot="${slot}"]`)?.classList ?? [])];

async function open() {
  await act(async () => root.render(<Dialog open><DialogPopup aria-label="Test">body</DialogPopup></Dialog>));
}

it("fades the scrim by opacity alone and brings the panel in on the app's ease-out", async () => {
  await open();
  expect(classes("dialog-backdrop")).toContain("transition-opacity");
  expect(classes("dialog-backdrop")).not.toContain("transition-all");
  // An entrance must start fast: ease-in-out spends its first frames barely moving.
  expect(classes("dialog-popup")).toContain("ease-out-bridge");
  expect(classes("dialog-popup")).not.toContain("ease-in-out");
  expect(classes("dialog-popup")).toContain("transition-[scale,opacity,translate]");
});
