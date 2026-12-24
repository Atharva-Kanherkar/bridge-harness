// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { readDockState, useDockLayout, type DockAction, type DockState } from "./dockLayout";

it("draws every frame of a resize and saves only the last width", () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  let state!: DockState;
  let dispatch!: (action: DockAction) => void;
  function Probe() {
    [state, dispatch] = useDockLayout("ws");
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => root.render(<Probe />));
  act(() => dispatch({ type: "set-width", width: 500, available: 1280, live: true }));
  expect(state.width).toBe(500);
  expect(readDockState("ws").width).toBe(440);
  act(() => dispatch({ type: "set-width", width: 520, available: 1280 }));
  expect(readDockState("ws").width).toBe(520);
  act(() => root.unmount());
});
