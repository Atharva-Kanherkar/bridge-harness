import { act } from "react";
import { stopPosition } from "./level-motion";

/** The slider's width where jsdom has no layout to measure. */
export const TEST_WIDTH = 272;

const pointer = (slider: Element, type: string, clientX: number) =>
  act(async () => { slider.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX, button: 0 })); });

export const pointerDown = (slider: Element, x: number) => pointer(slider, "pointerdown", x);
export const pointerMove = (slider: Element, x: number) => pointer(slider, "pointermove", x);
export const pointerUp = (slider: Element) => pointer(slider, "pointerup", 0);
export const pointerCancel = (slider: Element) => pointer(slider, "pointercancel", 0);

const plainTrack = (slider: Element) => ({ width: TEST_WIDTH, stops: Number(slider.getAttribute("aria-valuemax")) + 1, socket: false });

/** Clicks a stop of a slider whose levels are all plain stops. */
export async function pickStop(slider: Element, stop: number) {
  await pointerDown(slider, stopPosition(plainTrack(slider), stop));
  await pointerUp(slider);
}

/** Every plain stop's name, read by dragging across them and letting go of nothing. */
export async function readStops(slider: Element): Promise<(string | null)[]> {
  const track = plainTrack(slider);
  const names: (string | null)[] = [];
  await pointerDown(slider, 0);
  for (let stop = 0; stop < track.stops; stop++) {
    await pointerMove(slider, stopPosition(track, stop));
    names.push(slider.getAttribute("aria-valuetext"));
  }
  await pointerCancel(slider);
  return names;
}
