// @vitest-environment jsdom
import { act, createRef, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stopPosition, THUMB_WIDTH } from "./level-motion";
import { LEVEL_HOLD_MS, LevelSlider } from "./level-slider";
import { pickStop, pointerCancel, pointerDown, pointerMove, pointerUp, TEST_WIDTH } from "./levelSliderTestKit";

const levels = ["Low", "Medium", "High", "Ultracode"].map(label => ({ value: label.toLowerCase(), label }));
const track = { width: TEST_WIDTH, stops: 4 };
const GATE = stopPosition(track, 3);

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "requestAnimationFrame", "cancelAnimationFrame"] });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

const onChange = vi.fn();
const onPreview = vi.fn();
const render = async (props: Partial<ComponentProps<typeof LevelSlider>> = {}) => {
  onChange.mockClear();
  onPreview.mockClear();
  await act(async () => root.render(<LevelSlider label="Depth" levels={levels} value="high" gated onChange={onChange} onPreview={onPreview} {...props} />));
};
const slider = () => container.querySelector<HTMLElement>('[role="slider"]')!;
const text = () => slider().getAttribute("aria-valuetext");
const press = (key: string, options: KeyboardEventInit = {}) => act(async () => { slider().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options })); });
const wait = (ms: number) => act(async () => { vi.advanceTimersByTime(ms); });

const thumbCentre = () => Number.parseFloat(container.querySelector<HTMLElement>("[data-level-thumb]")!.style.transform.slice("translateX(".length)) + THUMB_WIDTH / 2;

describe("LevelSlider", () => {
  it("previews while dragged and changes once, on letting go", async () => {
    await render();
    await pointerDown(slider(), stopPosition(track, 0));
    expect(text()).toBe("Low");
    await pointerMove(slider(), stopPosition(track, 1));
    expect(text()).toBe("Medium");
    expect(onPreview).toHaveBeenLastCalledWith({ value: "medium", phase: "idle" });
    expect(onChange).not.toHaveBeenCalled();
    await pointerUp(slider());
    expect(onChange.mock.calls).toEqual([["medium"]]);
    expect(onPreview).toHaveBeenLastCalledWith(null);
  });

  it("names the level it is on over the track", async () => {
    await render({ value: "low" });
    const lit = () => [...container.querySelectorAll('[aria-hidden="true"] span.font-medium')].map(name => name.textContent);
    expect(lit()).toEqual(["Low"]);
    await pointerDown(slider(), stopPosition(track, 1));
    expect(lit()).toEqual(["Medium"]);
    await pointerMove(slider(), GATE);
    expect(lit()).toEqual(["Ultracode"]);
  });

  it("does not move a thumb picked up off its centre", async () => {
    await render({ value: "medium" });
    const at = stopPosition(track, 1) + 15;
    await pointerDown(slider(), at);
    await wait(500);
    expect(thumbCentre()).toBeCloseTo(stopPosition(track, 1));
    await pointerMove(slider(), at + 20);
    await wait(500);
    expect(thumbCentre()).toBeCloseTo(stopPosition(track, 1) + 20);
  });

  it("is under the pointer on the next frame", async () => {
    await render({ value: "low" });
    await pointerDown(slider(), 120);
    await wait(500);
    await pointerMove(slider(), 160);
    await wait(17);
    expect(thumbCentre()).toBe(160);
  });

  it("drops a cancelled drag", async () => {
    await render();
    await pointerDown(slider(), stopPosition(track, 0));
    await pointerCancel(slider());
    expect(onChange).not.toHaveBeenCalled();
    expect(text()).toBe("High");
  });

  it("drops a drag when the ladder changes under it", async () => {
    await render();
    await pointerDown(slider(), GATE);
    await render({ levels: levels.slice(0, 2), gated: false, value: "low" });
    await wait(LEVEL_HOLD_MS * 2);
    await pointerUp(slider());
    expect(onChange).not.toHaveBeenCalled();
    expect(text()).toBe("Low");
  });

  it("turns the gated level on only after a full hold on it", async () => {
    await render();
    await pointerDown(slider(), stopPosition(track, 2));
    await pointerMove(slider(), GATE);
    expect(onPreview).toHaveBeenLastCalledWith({ value: "high", phase: "holding" });
    await wait(LEVEL_HOLD_MS - 1);
    expect(onChange).not.toHaveBeenCalled();
    await wait(1);
    expect(onChange.mock.calls).toEqual([["ultracode"]]);
    // Letting go afterwards changes nothing more.
    await pointerUp(slider());
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("goes back when the hold is let go early or moves off it", async () => {
    await render();
    await pointerDown(slider(), GATE);
    await wait(LEVEL_HOLD_MS / 2);
    await pointerUp(slider());
    await wait(LEVEL_HOLD_MS * 2);
    expect(onChange).not.toHaveBeenCalled();

    await pointerDown(slider(), GATE);
    await pointerMove(slider(), stopPosition(track, 2));
    await wait(LEVEL_HOLD_MS * 2);
    await pointerUp(slider());
    expect(onChange).not.toHaveBeenCalled();
    expect(text()).toBe("High");
  });

  it("keeps the gated level through a click on its own thumb, and leaves it by a drag", async () => {
    await render({ value: "ultracode" });
    await pointerDown(slider(), GATE);
    await wait(LEVEL_HOLD_MS * 2);
    await pointerUp(slider());
    expect(onChange).not.toHaveBeenCalled();
    await pointerDown(slider(), GATE);
    await pointerMove(slider(), stopPosition(track, 1));
    await pointerUp(slider());
    expect(onChange.mock.calls).toEqual([["medium"]]);
  });

  it("takes two separate arrow presses to turn the gated level on", async () => {
    await render();
    await press("ArrowRight", { repeat: true });
    expect(onPreview).not.toHaveBeenCalledWith(expect.objectContaining({ phase: "armed" }));
    await press("ArrowRight");
    expect(onPreview).toHaveBeenLastCalledWith({ value: "high", phase: "armed" });
    expect(onChange).not.toHaveBeenCalled();
    // The left arrow only takes the first press back.
    await press("ArrowLeft");
    expect(onChange).not.toHaveBeenCalled();
    await press("ArrowRight");
    await press("ArrowRight");
    expect(onChange.mock.calls).toEqual([["ultracode"]]);
  });

  it("stops End at the last plain level, and steps down from the gated one", async () => {
    await render({ value: "low" });
    await press("End");
    expect(onChange).toHaveBeenLastCalledWith("high");
    await render({ value: "ultracode" });
    await press("ArrowLeft");
    expect(onChange.mock.calls).toEqual([["high"]]);
  });

  it("makes the last level a plain stop without a gate", async () => {
    await render({ gated: false, value: "low" });
    await pickStop(slider(), 3);
    expect(onChange.mock.calls).toEqual([["ultracode"]]);
  });

  it("reads as the default with no level, and the first arrow lands on the first one", async () => {
    await render({ value: null });
    expect(text()).toBe("Default");
    await press("ArrowRight");
    expect(onChange).toHaveBeenLastCalledWith("low");
  });

  it.each([["read-only", { onChange: undefined }, "aria-readonly"], ["disabled", { disabled: true }, "aria-disabled"]] as const)("ignores the pointer and the keys while %s", async (_name, props, attribute) => {
    await render(props);
    expect(slider().getAttribute(attribute)).toBe("true");
    await pointerDown(slider(), stopPosition(track, 0));
    await pointerUp(slider());
    await press("Home");
    expect(onChange).not.toHaveBeenCalled();
    expect(text()).toBe("High");
  });

  it("hands its element to a ref", async () => {
    const ref = createRef<HTMLDivElement>();
    await render({ ref });
    expect(ref.current).toBe(slider());
  });
});
