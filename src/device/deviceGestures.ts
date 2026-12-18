// Pointer and wheel input as fingers on a device screen.
//
// Ported from Orca's emulator pane (MIT, see THIRD_PARTY_NOTICES.md):
// input/emulator-screen-gesture.ts and input/use-emulator-wheel-gesture.ts.
// Android sends its frames upright, so Orca's rotation maths is left out.

export type ScreenPoint = { x: number; y: number };
export type TouchPoint = ScreenPoint & { phase: "begin" | "move" | "end" };
type RectLike = { left: number; top: number; width: number; height: number };
type Sample = { clientX: number; clientY: number };
type WheelSample = Sample & { deltaMode?: number; deltaX: number; deltaY: number };

const DOM_DELTA_LINE = 1;
const DOM_DELTA_PAGE = 2;
const SENSITIVITY = 1.2;
// Android keeps the screen edges for its own gestures.
const NEAR = 0.12;
const FAR = 0.88;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** Where on the screen a pointer is, 0..1 on each axis. `null` off the screen,
 *  unless `held`: a finger that slides off stays on the edge it left by. */
export function toScreenPoint(sample: Sample, rect: RectLike, held = false): ScreenPoint | null {
  if (rect.width <= 0 || rect.height <= 0) return null;
  const x = (sample.clientX - rect.left) / rect.width;
  const y = (sample.clientY - rect.top) / rect.height;
  if (held) return { x: clamp(x, 0, 1), y: clamp(y, 0, 1) };
  return x < 0 || x > 1 || y < 0 || y > 1 ? null : { x, y };
}

function pixels(delta: number, mode: number | undefined, page: number): number {
  return mode === DOM_DELTA_LINE ? delta * 16 : mode === DOM_DELTA_PAGE ? delta * page : delta;
}

/** A wheel event as a finger: it moves against the scroll. */
export function toWheelDrag(sample: WheelSample, rect: RectLike): { start: ScreenPoint; delta: ScreenPoint } | null {
  const start = toScreenPoint(sample, rect);
  if (!start) return null;
  const x = pixels(sample.deltaX, sample.deltaMode, rect.width);
  const y = pixels(sample.deltaY, sample.deltaMode, rect.height);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { start, delta: { x: (-x / rect.width) * SENSITIVITY, y: (-y / rect.height) * SENSITIVITY } };
}

/** The next stretch of a scrolling finger. It stays off the edges: one that
 *  reaches an edge lifts and starts again from the other side. */
export function wheelStep(point: ScreenPoint, delta: ScreenPoint): { start: ScreenPoint; end: ScreenPoint } | null {
  if (Math.hypot(delta.x, delta.y) < 1e-9) return null;
  const start = { x: clamp(point.x, NEAR, FAR), y: clamp(point.y, NEAR, FAR) };
  for (const axis of ["x", "y"] as const) {
    if (start[axis] <= NEAR && delta[axis] < 0) start[axis] = FAR;
    else if (start[axis] >= FAR && delta[axis] > 0) start[axis] = NEAR;
  }
  const limit = (axis: "x" | "y") => (delta[axis] < 0 ? NEAR : FAR);
  const reach = (axis: "x" | "y") => (delta[axis] === 0 ? Infinity : (limit(axis) - start[axis]) / delta[axis]);
  const [xReach, yReach] = [reach("x"), reach("y")];
  const fraction = Math.min(1, xReach, yReach);
  return {
    start,
    end: {
      x: fraction === xReach ? limit("x") : start.x + delta.x * fraction,
      y: fraction === yReach ? limit("y") : start.y + delta.y * fraction,
    },
  };
}

type Scroll = {
  at: ScreenPoint;
  remaining: ScreenPoint;
  moveTimer: ReturnType<typeof setTimeout> | null;
  endTimer: ReturnType<typeof setTimeout> | null;
  tailFrames: number;
  firstMove: boolean;
};

/** Turns a stream of wheel events into one finger that eases to a stop. */
export class WheelFinger {
  private scroll: Scroll | null = null;
  constructor(private readonly send: (point: TouchPoint) => boolean) {}

  queue({ start, delta }: { start: ScreenPoint; delta: ScreenPoint }): void {
    let scroll = this.scroll;
    if (!scroll) {
      const step = wheelStep(start, delta);
      if (!step || !this.send({ ...step.start, phase: "begin" })) return;
      scroll = { at: step.start, remaining: { x: 0, y: 0 }, moveTimer: null, endTimer: null, tailFrames: 0, firstMove: true };
      this.scroll = scroll;
    }
    scroll.remaining = { x: scroll.remaining.x + delta.x, y: scroll.remaining.y + delta.y };
    scroll.tailFrames = 0;
    if (scroll.endTimer !== null) clearTimeout(scroll.endTimer);
    scroll.endTimer = null;
    // A first move in the touch-down frame is not seen as a drag.
    scroll.moveTimer ??= setTimeout(this.advance, 16);
  }

  /** Lift the finger now. */
  release = (): void => {
    const scroll = this.scroll;
    this.scroll = null;
    if (!scroll) return;
    if (scroll.moveTimer !== null) clearTimeout(scroll.moveTimer);
    if (scroll.endTimer !== null) clearTimeout(scroll.endTimer);
    this.send({ ...scroll.at, phase: "end" });
  };

  private readonly advance = (): void => {
    const scroll = this.scroll;
    if (!scroll) return;
    const distance = Math.hypot(scroll.remaining.x, scroll.remaining.y);
    // An even, slow release: a final jump would be read as a fling.
    if (scroll.tailFrames === 0 && !scroll.firstMove && distance <= 0.01) scroll.tailFrames = 6;
    const fraction = scroll.tailFrames > 0 ? 1 / scroll.tailFrames : scroll.firstMove ? Math.min(0.9, 0.012 / distance) : 0.35;
    const step = wheelStep(scroll.at, { x: scroll.remaining.x * fraction, y: scroll.remaining.y * fraction });
    scroll.moveTimer = null;
    if (!step) {
      scroll.endTimer = setTimeout(this.release, 80);
      return;
    }
    if (step.start.x !== scroll.at.x || step.start.y !== scroll.at.y) {
      this.send({ ...scroll.at, phase: "end" });
      if (!this.send({ ...step.start, phase: "begin" })) {
        this.scroll = null;
        return;
      }
      scroll.at = step.start;
      scroll.firstMove = true;
    } else {
      const moved = { x: step.end.x - step.start.x, y: step.end.y - step.start.y };
      scroll.firstMove = false;
      if (scroll.tailFrames > 0 && Math.hypot(moved.x, moved.y) >= distance * fraction - 1e-9) scroll.tailFrames--;
      scroll.remaining = { x: scroll.remaining.x - moved.x, y: scroll.remaining.y - moved.y };
      scroll.at = step.end;
      this.send({ ...step.end, phase: "move" });
    }
    if (Math.hypot(scroll.remaining.x, scroll.remaining.y) < 1e-9) scroll.endTimer = setTimeout(this.release, 80);
    else scroll.moveTimer = setTimeout(this.advance, 16);
  };
}
