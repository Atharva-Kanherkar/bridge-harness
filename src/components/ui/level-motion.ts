// The level slider's motion. React says where the thumb rests; between renders
// this keeps it under the pointer and draws the dots around it, one frame at a
// time and only while something moves.

export const THUMB_WIDTH = 38;
export const TRACK_HEIGHT = 32;
const INSET = 4;
/** From an end of the track to the centre of the stop nearest it. */
export const END = INSET + THUMB_WIDTH / 2;
const GLIDE_MS = 160;
const DOT = 3;
const PITCH = 4;
const ROWS = 7;

export type LevelTrack = { width: number; stops: number };

export function stopPosition(track: LevelTrack, index: number): number {
  if (index <= 0 || track.stops < 2) return END;
  return END + index * (track.width - 2 * END) / (track.stops - 1);
}

export function nearestStop(track: LevelTrack, x: number): number {
  if (track.stops < 2) return 0;
  const step = (track.width - 2 * END) / (track.stops - 1);
  return Math.max(0, Math.min(track.stops - 1, Math.round((x - END) / step)));
}

export function withinTrack(track: LevelTrack, x: number): number {
  return Math.max(END, Math.min(track.width - END, x));
}

/** A fixed number from 0 to 1 for each cell, so the dots never flicker. */
function grain(column: number, row: number, salt: number): number {
  const wave = Math.sin(column * 12.9898 + row * 78.233 + salt * 37.719) * 43758.5453;
  return wave - Math.floor(wave);
}

/** `calm` lands every change at once instead of gliding to it. */
export function createLevelMotion(parts: { thumb: HTMLElement; dots: HTMLCanvasElement }, calm: boolean) {
  // Asked for only once the canvas has a size to draw at.
  const context = parts.dots.clientWidth ? parts.dots.getContext("2d") : null;
  let width = 0;
  let lit = false;
  let target: number | null = null;
  let shown = 0;
  /** How far the thumb was from its target when the glide to it began. */
  let distance = 0;
  let startedAt: number | null = null;
  let gliding = false;
  let frame = 0;

  const drawDots = () => {
    if (!context) return;
    context.clearRect(0, 0, width, TRACK_HEIGHT);
    if (!lit) return;
    // Runs on around the thumb and ends in its curve, so the thumb sits inside.
    const end = shown + END;
    const radius = TRACK_HEIGHT / 2;
    context.save();
    context.beginPath();
    context.moveTo(0, 0);
    context.arc(end - radius, radius, radius, -Math.PI / 2, Math.PI / 2);
    context.lineTo(0, TRACK_HEIGHT);
    context.clip();
    for (let column = 0; column * PITCH < end; column++) {
      const x = column * PITCH;
      const near = Math.min(1, x / shown);
      context.globalAlpha = 0.04 + 0.22 * near;
      context.fillRect(x, 0, PITCH, TRACK_HEIGHT);
      for (let row = 0; row < ROWS; row++) {
        if (grain(column, row, 0) > 0.4 + 0.45 * near) continue;
        context.globalAlpha = (0.35 + 0.6 * near) * (0.5 + 0.5 * grain(column, row, 1));
        context.fillRect(x, 2 + row * PITCH, DOT, DOT);
      }
    }
    context.restore();
  };

  const draw = () => {
    parts.thumb.style.transform = `translateX(${shown - THUMB_WIDTH / 2}px)`;
    drawDots();
  };

  const step = (now: number) => {
    frame = 0;
    if (target === null) return;
    // Counted from the first frame drawn, so a slow render does not eat it.
    startedAt ??= now;
    const spent = gliding ? Math.min(1, (now - startedAt) / GLIDE_MS) : 1;
    gliding = spent < 1;
    shown = target + distance * (1 - spent) ** 3;
    draw();
    if (gliding) wake();
  };
  const wake = () => { if (!frame) frame = requestAnimationFrame(step); };

  return {
    /** Sizes the canvas and takes the color its class gives it. */
    paint(next: { width: number; lit: boolean }) {
      if (width !== next.width) {
        width = next.width;
        target = null;
        if (context) {
          const density = window.devicePixelRatio || 1;
          parts.dots.width = width * density;
          parts.dots.height = TRACK_HEIGHT * density;
          context.scale(density, density);
        }
      }
      lit = next.lit;
      if (context) context.fillStyle = getComputedStyle(parts.dots).color;
      if (target !== null) wake();
    },
    /** Glides to a new place. */
    glide(x: number) {
      if (target === x) return;
      const first = target === null;
      target = x;
      if (first || calm) {
        shown = x;
        gliding = false;
        draw();
        return;
      }
      distance = shown - x;
      startedAt = null;
      gliding = true;
      wake();
    },
    /** Stays under the pointer; a glide already under way keeps closing in on it. */
    follow(x: number) {
      target = x;
      wake();
    },
    stop() {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      target = null;
    },
  };
}
