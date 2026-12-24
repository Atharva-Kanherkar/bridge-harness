// Draws the scenes that ship with Bridge, src/themes/scenes/*.webp.
//
//   node scripts/theme-scenes.mjs [out dir] [scene]        (needs cwebp)
//
// Each scene is a function from a point to a color, so nothing here is a photo
// and there is nothing to license. They are drawn once and shipped as pictures:
// at this size one takes seconds, and a theme has to be on in a frame.
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const { floor, sin, exp, abs, max, pow, sqrt, hypot } = Math;
const clamp = value => (value < 0 ? 0 : value > 1 ? 1 : value);
const smooth = (from, to, value) => { const t = clamp((value - from) / (to - from)); return t * t * (3 - 2 * t); };
const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const add = (a, b, t) => [a[0] + b[0] * t, a[1] + b[1] * t, a[2] + b[2] * t];
const rgb = hex => [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16));

const random = new Float32Array(65_536);
for (let index = 0, seed = 12_345; index < random.length; index += 1) random[index] = (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;
const at = (i, j) => random[(i * 73 + j * 4211 + ((i * j) & 255) * 17) & 65_535];
function noise(x, y) {
  const i = floor(x), j = floor(y);
  const ease = t => t * t * t * (t * (t * 6 - 15) + 10);
  const u = ease(x - i), v = ease(y - j);
  const a = at(i, j), b = at(i + 1, j), c = at(i, j + 1), d = at(i + 1, j + 1);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}
function layered(x, y, octaves) {
  let sum = 0, weight = 0.5, total = 0;
  for (; octaves > 0; octaves -= 1) { sum += weight * noise(x, y); total += weight; weight *= 0.5; x = x * 2.03 + 17.1; y = y * 2.03 + 9.2; }
  return sum / total;
}

/** Each takes the picture's width over its height, and gives the color at (x, y), both in heights. `e` is about a pixel. */
const SCENES = {
  /** Quiet blue mountains, one small moon. */
  ridge(wide) {
    const sky = rgb("#070a13"), haze = rgb("#41526e"), near = rgb("#05070d"), mist = rgb("#5d6f8c");
    const ranges = Array.from({ length: 6 }, (_, index) => {
      const heights = new Map();
      return {
        y: 0.6 + index * 0.083,
        height(x) {
          let found = heights.get(x);
          if (found === undefined) {
            let sum = 0, weight = 1, total = 0, q = x * (2.1 + index * 0.3) + index * 13.7 + 3;
            for (let octave = 0; octave < 7; octave += 1) {
              const n = noise(q, index * 7 + octave);
              sum += weight * (octave < 4 ? 1 - abs(2 * n - 1) : n);
              total += weight; weight *= 0.47; q *= 2.07;
            }
            found = (sum / total - 0.45) * (0.4 - index * 0.03) * (0.55 + 0.75 * noise(x * 1.1 + index * 3, index + 2));
            heights.set(x, found);
          }
          return found;
        },
      };
    });
    return (x, y, e) => {
      let color = mix(sky, haze, pow(clamp(y / 0.68), 1.9));
      const moon = hypot(x - wide * 0.87, y - 0.27);
      color = add(color, [150, 170, 205], exp(-moon * 9) * 0.22);
      color = mix(color, [232, 236, 240], smooth(0.0265 + e, 0.0265 - e, moon) * 0.95);
      ranges.forEach((range, index) => {
        const edge = range.y - range.height(x), inside = smooth(edge - e, edge + e, y);
        if (inside <= 0) return;
        const depth = pow((index + 1) / 6, 0.8);
        const land = mix(mix(haze, near, depth), mist, smooth(-0.1, 0.1, y - range.y) * 0.8 * (1 - depth * 0.8) * (0.55 + 0.7 * layered(x * 1.6 + index * 5, y * 4, 3)));
        color = mix(color, land, inside);
      });
      return color;
    };
  },
  /** The edge of a planet just before sunrise. */
  "first-light"(wide) {
    return (x, y) => {
      const across = x - wide * 0.5, sun = 0.2, height = hypot(across, y - 2.52) - 1.9;
      const close = exp(-pow((across - sun) / 0.42, 2)), around = exp(-pow((across - sun) / 0.95, 2));
      let color = [3, 4, 8];
      const star = at(floor(x * 230), floor(y * 230));
      if (height > 0.02 && star > 0.9975) color = add(color, [190, 205, 235], (star - 0.9975) * 260 * smooth(0.02, 0.25, height));
      if (height > 0) {
        color = add(color, [60, 120, 220], exp(-height * 17) * (0.12 + 0.75 * around));
        color = add(color, [150, 195, 255], exp(-height * 70) * (0.1 + 0.8 * around));
        color = add(color, [255, 226, 190], exp(-height * 190) * (0.05 + 1.1 * close));
      } else {
        color = add(color, [70, 120, 200], exp(height * 38) * (0.05 + 0.5 * around));
        color = add(color, [255, 225, 190], exp(height * 260) * close);
      }
      const glow = hypot(across - sun, y - 0.63);
      return add(add(color, [255, 240, 220], exp(-glow * 46) * 1.5), [110, 150, 230], exp(-glow * 7) * 0.22);
    };
  },
  /** One dune, low sun, long shadow. */
  dune(wide) {
    const peak = wide * 0.6, top = 0.36;
    return (x, y, e) => {
      let color = mix([13, 11, 11], [58, 42, 35], pow(clamp(y / 0.75), 1.5));
      const far = 0.6 - 0.05 * sin(x * 1.7 + 0.6) - 0.03 * sin(x * 3.1);
      color = mix(color, mix([44, 31, 26], [20, 15, 14], clamp((y - far) * 4)), smooth(far - e * 3, far + e * 3, y));
      const from = x - peak, slope = sqrt(from * from + 0.004) - 0.063;
      const outline = top + (from < 0 ? 0.62 * slope * (1 - 0.28 * clamp(-from)) : 0.7 * slope * (1 - 0.36 * clamp(from)));
      const inside = smooth(outline - e * 1.4, outline + e * 1.4, y);
      if (inside <= 0) return color;
      const down = y - top, side = x - (peak + 0.2 * sin(down * 6.2) * down * 2.1 - 0.35 * down * down);
      const lit = smooth(e * 2 + 0.002, -e * 2 - 0.002 - 0.012 * down * 3, side);
      const ripple = sin(y * 150 + x * 34 + 7 * layered(x * 5, y * 7, 3)) * 0.5 + 0.5;
      let light = mix([196, 128, 82], [92, 54, 36], clamp(-side * 1.15 + down * 0.35));
      light = mix(light, [238, 178, 124], exp(side * 16) * 0.5 * clamp(1 - down * 0.8));
      light = add(light, [-22, -15, -11], ripple * smooth(0.04, 0.35, down) * 0.75);
      const shade = add(mix([17, 12, 12], [36, 25, 22], clamp(side * 1.1)), [60, 36, 24], exp(-side * 30) * 0.1);
      return mix(color, mix(shade, light, lit), inside);
    };
  },
  /** Folds of dark wine red silk. */
  silk(wide) {
    return (x, y) => {
      const wave = x * 1.5 + y * 2.5 + layered(x * 0.75 + 3, y * 0.55 + 1, 2) * 4.6 + noise(x * 1.5 + 7, y * 1.1 + 4) * 0.7;
      const fold = floor(wave), part = wave - fold, strength = 0.6 + 0.55 * at(fold + 9, 3), glow = noise(x * 0.9 + 2, y * 0.9 + 8);
      let color = mix([10, 5, 10], [122, 40, 70], pow(part, 2.4) * (1 - smooth(0.9, 1, part)) * strength * (0.55 + 0.8 * glow));
      color = add(color, [230, 130, 140], exp(-pow((part - 0.86) / 0.05, 2)) * 0.3 * strength * smooth(0.3, 0.75, glow));
      return mix(color, [8, 5, 9], clamp(hypot(((x - wide * 0.62) / wide) * 1.35, y - 0.5) - 0.32) * 0.8);
    };
  },
};

function draw(scene, width, height) {
  const color = SCENES[scene](width / height), pixels = Buffer.alloc(width * height * 3);
  let place = 0, seed = 7;
  for (let j = 0; j < height; j += 1) {
    for (let i = 0; i < width; i += 1) {
      seed = (seed * 16_807) % 2_147_483_647;
      // Grain, so that slow gradients do not show steps. The quality below keeps it.
      const grain = (seed / 2_147_483_647 - 0.5) * 6;
      for (const part of color(i / height, j / height, 0.9 / height)) pixels[place++] = max(0, Math.min(255, part + grain));
    }
  }
  return Buffer.concat([Buffer.from(`P6\n${width} ${height}\n255\n`), pixels]);
}

const [out = fileURLToPath(new URL("../src/themes/scenes", import.meta.url)), only] = process.argv.slice(2);

function write(scene) {
  const scratch = mkdtempSync(join(tmpdir(), "theme-scenes-"));
  try {
    writeFileSync(join(scratch, "scene.ppm"), draw(scene, 2560, 1600));
    for (const [name, ...options] of [[scene, "-q", "93", "-sns", "0"], [`${scene}-small`, "-q", "80", "-resize", "480", "300"]]) {
      const file = join(out, `${name}.webp`);
      execFileSync("cwebp", ["-quiet", "-m", "6", "-sharp_yuv", ...options, join(scratch, "scene.ppm"), "-o", file]);
      console.log(name, `${Math.round(statSync(file).size / 1024)} KB`);
    }
  } finally {
    rmSync(scratch, { recursive: true });
  }
}

if (only) write(only);
else {
  // One process for each scene: they do not wait for each other.
  for (const scene of Object.keys(SCENES)) {
    execFile(process.execPath, [fileURLToPath(import.meta.url), out, scene], (error, said) => {
      process.stdout.write(said);
      if (error) { console.error(error.message); process.exitCode = 1; }
    });
  }
}
