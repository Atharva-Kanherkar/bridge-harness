// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseScene } from "./drawingScene";

// Excalidraw needs a real canvas. Only its SVG export matters here, held until
// the test lets it land.
const exported = vi.hoisted(() => ({ resolve: (_svg: SVGSVGElement) => {} }));
vi.mock("@excalidraw/excalidraw", () => ({
  CaptureUpdateAction: { IMMEDIATELY: "IMMEDIATELY", NEVER: "NEVER", EVENTUALLY: "EVENTUALLY" },
  Excalidraw: () => null,
  convertToExcalidrawElements: (elements: unknown[]) => elements,
  exportToSvg: () => new Promise<SVGSVGElement>(resolve => { exported.resolve = resolve; }),
  getSceneVersion: () => 0,
}));
vi.mock("@excalidraw/excalidraw/index.css", () => ({}));

const { DrawingPreview } = await import("./drawingCanvas");

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

const SCENE = parseScene(JSON.stringify({
  type: "excalidraw",
  version: 2,
  source: "bridge",
  elements: [{ id: "r1", type: "rectangle", x: 0, y: 0, width: 10, height: 10, version: 1 }],
  appState: {},
  files: {},
}));

describe("DrawingPreview", () => {
  it("holds the drawing's place with a skeleton until its SVG is exported", async () => {
    expect(SCENE).not.toBeNull();
    await act(async () => { root.render(<DrawingPreview scene={SCENE!} dark={false} />); });
    expect(host.querySelector('[role="status"]')?.getAttribute("aria-label")).toBe("Opening the drawing");
    expect(host.querySelector("[data-drawing-host]")?.classList.contains("hidden")).toBe(true);

    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("width", "600");
    svg.setAttribute("height", "900");
    await act(async () => { exported.resolve(svg); });
    expect(host.querySelector('[role="status"]')).toBeNull();
    expect(host.querySelector("[data-drawing-host] svg")).toBe(svg);
    expect(host.querySelector("[data-drawing-host]")?.classList.contains("hidden")).toBe(false);
    // Drawn at its own size and scaled by width alone: a height cap would
    // shrink a tall drawing's labels below the words around it.
    expect(svg.getAttribute("width")).toBe("600");
    expect(svg.hasAttribute("height")).toBe(false);
    expect(svg.getAttribute("class")).toContain("max-w-full");
    expect(svg.getAttribute("class")).not.toMatch(/max-h-/);
  });
});
