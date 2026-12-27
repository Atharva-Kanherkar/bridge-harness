// The level slider's motion: a spring for the knob, the liquid neck that pulls
// toward the socket, the burst and the stars. React draws the parts and says
// where they should be; this moves them between frames without a render.

export const KNOB_RADIUS = 14;
export const SOCKET_WIDTH = 38;
export const TRACK_HEIGHT = 22;
export const SPARKS = 14;
const MIDDLE = 16;
/** How far past the last stop the pointer goes before the socket takes hold. */
const PULL_DISTANCE = 16;
const STAR_COUNT = 42;
const BURST_SECONDS = 0.55;

export type LevelTrack = {
  width: number;
  /** Stops on the track itself; a gated last level is the socket, not a stop. */
  stops: number;
  socket: boolean;
};

export type LevelAim = LevelTrack & {
  /** The stop the knob rests on, or -1 for the provider's own default. */
  index: number;
  unlocked: boolean;
  hot: boolean;
  pulling: boolean;
  /** Where the pointer holds the knob, or null when it rests on its stop. */
  pointer: number | null;
};

export type LevelParts = {
  track: HTMLElement;
  fill: HTMLElement;
  knob: SVGCircleElement;
  neck: SVGPathElement;
  glyph: SVGGElement;
  sparks: SVGGElement;
  stars: HTMLCanvasElement;
};

const lastX = (track: LevelTrack) => (track.socket ? track.width - SOCKET_WIDTH : track.width) - KNOB_RADIUS;

export function stopPosition(track: LevelTrack, index: number): number {
  if (index <= 0 || track.stops < 2) return KNOB_RADIUS;
  return KNOB_RADIUS + index * (lastX(track) - KNOB_RADIUS) / (track.stops - 1);
}

export function nearestStop(track: LevelTrack, x: number): number {
  if (track.stops < 2) return 0;
  const step = (lastX(track) - KNOB_RADIUS) / (track.stops - 1);
  return Math.max(0, Math.min(track.stops - 1, Math.round((x - KNOB_RADIUS) / step)));
}

export function reachesSocket(track: LevelTrack, x: number): boolean {
  return track.socket && x > lastX(track) + PULL_DISTANCE;
}

function targetsFor(aim: LevelAim) {
  const track = aim.socket && !aim.unlocked ? aim.width - SOCKET_WIDTH : aim.width;
  const end = lastX(aim);
  const knob = aim.unlocked ? aim.width - KNOB_RADIUS
    : aim.pulling ? end + 4
    : aim.pointer !== null ? Math.max(KNOB_RADIUS, Math.min(end, aim.pointer))
    : stopPosition(aim, aim.index);
  return { track, knob, neck: aim.pulling ? 1 : 0 };
}

/** `calm` lands every change on its last frame and draws no stars or sparks. */
export function createLevelMotion(parts: LevelParts, calm: boolean) {
  let aim: LevelAim | null = null;
  let knob = 0;
  let velocity = 0;
  let track = 0;
  let neck = 0;
  let previous = 0;
  let frame = 0;
  let burstAge = BURST_SECONDS;
  let burstX = 0;
  // Asked for only once the canvas has a size to draw at.
  const context = calm || !parts.stars.clientWidth ? null : parts.stars.getContext("2d");
  let stars: { x: number; y: number; radius: number; speed: number; phase: number }[] = [];
  let sparks: { distance: number; radius: number }[] = [];

  const draw = (seconds: number, now: number) => {
    if (!aim) return;
    const socketX = aim.width - KNOB_RADIUS;
    parts.track.style.width = `${track}px`;
    parts.fill.style.width = `${aim.hot ? track : aim.index < 0 && aim.pointer === null ? 0 : knob}px`;
    parts.knob.setAttribute("cx", String(knob));
    parts.glyph.setAttribute("transform", `translate(${aim.unlocked ? knob : socketX},${MIDDLE})`);
    if (aim.socket && !aim.unlocked && neck > 0.02) {
      const waist = 11 * neck;
      const middle = (knob + socketX) / 2;
      parts.neck.setAttribute("d", `M${knob} 2.5Q${middle} ${MIDDLE - waist} ${socketX} 3.5V28.5Q${middle} ${MIDDLE + waist} ${knob} 29.5Z`);
    } else parts.neck.setAttribute("d", "");

    burstAge = Math.min(BURST_SECONDS, burstAge + seconds);
    const spent = burstAge / BURST_SECONDS;
    [...parts.sparks.children].forEach((spark, index) => {
      const seed = sparks[index];
      const angle = index / SPARKS * Math.PI * 2;
      const distance = KNOB_RADIUS + (seed?.distance ?? 0) * (1 - (1 - spent) ** 3) * 0.8;
      spark.setAttribute("cx", String(burstX + Math.cos(angle) * distance));
      spark.setAttribute("cy", String(MIDDLE + Math.sin(angle) * distance));
      spark.setAttribute("r", String(seed?.radius ?? 0));
      spark.setAttribute("opacity", String(seed ? 1 - spent : 0));
    });

    if (!context || !aim.hot) return;
    const drift = aim.unlocked ? 2.6 : 1;
    context.clearRect(0, 0, aim.width, TRACK_HEIGHT);
    for (const star of stars) {
      star.x += star.speed * seconds * drift;
      if (star.x > aim.width) star.x = 0;
      context.globalAlpha = 0.35 + 0.55 * Math.abs(Math.sin(now / 1000 * 1.3 + star.phase));
      context.beginPath();
      context.arc(star.x, star.y, star.radius, 0, Math.PI * 2);
      context.fill();
    }
  };

  const step = (now: number) => {
    frame = 0;
    if (!aim) return;
    const seconds = Math.min(0.032, Math.max(0, (now - previous) / 1000));
    previous = now;
    const target = targetsFor(aim);
    const held = aim.pointer !== null;
    velocity += ((target.knob - knob) * (held ? 900 : 420) - velocity * (held ? 60 : 30)) * seconds;
    knob += velocity * seconds;
    track += (target.track - track) * Math.min(1, seconds * 16);
    neck += (target.neck - neck) * Math.min(1, seconds * 14);
    const moving = Math.abs(target.knob - knob) > 0.1 || Math.abs(velocity) > 1 || Math.abs(target.track - track) > 0.2 || Math.abs(target.neck - neck) > 0.01;
    if (!moving) settle();
    draw(seconds, now);
    if (moving || burstAge < BURST_SECONDS || (aim.hot && context)) wake();
  };

  const wake = () => {
    if (!frame) frame = requestAnimationFrame(step);
  };

  const settle = () => {
    if (!aim) return;
    const target = targetsFor(aim);
    knob = target.knob;
    track = target.track;
    neck = target.neck;
    velocity = 0;
  };

  const scatterStars = (width: number) => {
    if (!context) return;
    const density = window.devicePixelRatio || 1;
    parts.stars.width = width * density;
    parts.stars.height = TRACK_HEIGHT * density;
    context.scale(density, density);
    context.fillStyle = getComputedStyle(parts.stars).color;
    stars = Array.from({ length: STAR_COUNT }, () => ({
      x: Math.random() * width,
      y: 2 + Math.random() * 18,
      radius: 0.4 + Math.random() * 0.9,
      speed: 3 + Math.random() * 9,
      phase: Math.random() * 6,
    }));
  };

  return {
    aim(next: LevelAim) {
      const resized = aim?.width !== next.width;
      aim = next;
      if (resized) scatterStars(next.width);
      if (resized || calm) {
        settle();
        draw(0, performance.now());
      }
      if (calm || frame) return;
      previous = performance.now();
      wake();
    },
    burst() {
      if (calm || !aim) return;
      burstX = targetsFor(aim).knob;
      burstAge = 0;
      sparks = Array.from({ length: SPARKS }, () => ({ distance: 18 + Math.random() * 12, radius: 1.2 + Math.random() * 1.2 }));
      wake();
    },
    stop() {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      aim = null;
    },
  };
}
