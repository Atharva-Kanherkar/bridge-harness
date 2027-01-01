// @vitest-environment jsdom
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pointerDown, pointerUp, TEST_WIDTH } from "../ui/levelSliderTestKit";
import { rememberRegistryAgents, resetRegistryAgents } from "../../acpRegistry";
import { effortLevelsFrom } from "./effortLevels";
import { HarnessMark } from "../harnessMarks";
import { ThinkingSection } from "./ThinkingSection";

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

const render = (value: string | null, levels = ["low", "high", "max", "ultracode"], harness = "claude") => act(async () => root.render(<><HarnessMark harness={harness} /><ThinkingSection
  harness={harness} levels={effortLevelsFrom(levels)} value={value} onChange={vi.fn()} disabled={false} loading={false}
  speedTiers={[]} speed={null} speedDisabled={false}
  sliderRef={createRef<HTMLDivElement>()}
/></>));
const read = () => ["effort-title", "effort-caption"].map(id => container.querySelector(`[data-testid="${id}"]`)!.textContent);
const slider = () => container.querySelector('[role="slider"]')!;

it("names the level", async () => {
  await render("high");
  expect(read()).toEqual(["High", "Thinking"]);
  await render(null);
  expect(read()).toEqual(["Default", "Thinking"]);
});

it("says so when the model has no thinking levels", async () => {
  await render(null, []);
  expect(read()).toEqual(["No thinking levels", ""]);
  expect(slider()).toBeNull();
});

it("says what a hold is waiting for, then goes back", async () => {
  await render("max");
  await pointerDown(slider(), TEST_WIDTH - 10);
  expect(read()).toEqual(["Ultracode", "Keep holding to enable"]);
  expect(container.querySelector('[role="status"]')!.textContent).toContain("Keep holding to enable");
  await pointerUp(slider());
  expect(read()).toEqual(["Max", "Uses your limits faster"]);
});

it("says a second right arrow is needed", async () => {
  await render("max");
  await act(async () => { slider().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
  expect(read()).toEqual(["Ultracode", "Press right again to enable"]);
});

it("warns about limits only at the top", async () => {
  await render("high");
  expect(read()[1]).toBe("Thinking");
  await render("max");
  expect(read()[1]).toBe("Uses your limits faster");
  await render("ultracode");
  expect(read()[1]).toBe("Teams of agents, fastest use");
});

it("turns the color of a registry agent's one-color logo once it is read, and so does the mark", async () => {
  const pixels = new Uint8ClampedArray(Array.from({ length: 1024 }, () => [20, 120, 255, 255]).flat());
  const context = { drawImage: vi.fn(), getImageData: () => ({ data: pixels }) };
  let loaded = () => {};
  vi.stubGlobal("Image", class { onload = () => {}; set src(_: string) { loaded = () => this.onload(); } });
  const canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as unknown as CanvasRenderingContext2D & ImageBitmapRenderingContext);
  try {
    const icon = "data:image/svg+xml;base64,PHN2ZyBpZD0iYmx1ZSIvPg==";
    rememberRegistryAgents({ agents: [{ id: "blue-agent", name: "Blue", version: "1", description: "", authors: [], license: "MIT", distributions: [], delisted: false, icon }] });
    await render("high", undefined, "blue-agent");
    const inked = () => container.querySelector<SVGElement>('[data-harness="blue-agent"] .text-level');
    expect(slider().getAttribute("data-level-tone")).toBe("neutral");
    expect(inked()).toBeNull();
    await act(async () => loaded());
    expect(slider().getAttribute("data-level-tone")).toBe("logo");
    expect((slider() as HTMLElement).style.getPropertyValue("--logo-light")).toBe("#1478ff");
    expect(inked()!.style.getPropertyValue("--logo-light")).toBe("#1478ff");
  } finally {
    canvas.mockRestore();
    vi.unstubAllGlobals();
    act(resetRegistryAgents);
  }
});
