A scene is a still picture that fills Bridge's window behind the chat. Bridge renders your HTML once, keeps the picture, and never runs the page again.

What makes one good:
- One subject, a lot of empty space. If you can name three things in it, take two away.
- Dark for a dark theme: most of it near black (under 20% brightness), one soft source of light, and only that part bright.
- Two or three colors that are close to each other. Quiet, a little gray. No rainbow, no neon.
- Light has to have a reason: a moon, a low sun, a window. Shade falls away from it.
- Depth from haze: what is far is paler and closer to the sky's color.
- Slow gradients, one crisp edge. No outlines, no clip art, no flat vector shapes, no glow around everything.
- Put the subject right of the middle or low down, away from the edges: text sits in the middle, and a narrow window crops the sides.
- No words, letters, logos, people or faces, and nothing that moves.

It can be a place (mountains, water, a night sky) or only light: folds, smoke, a slow gradient, black and white film. When they ask for sleek, minimal or abstract, or name no thing, draw light.

How to draw it: call paint((x, y, e) => [r, g, b]) once, in a script. x runs from 0 to wide (about 1.6), y from 0 at the top to 1 at the bottom, e is about a pixel, for a soft edge. Colors are 0 to 255. There to use: wide, clamp, smooth(from, to, value), mix(a, b, t), add(a, b, amount), rgb("#rrggbb"), noise(x, y) and layered(x, y, octaves) from 0 to 1, chance(i, j), and abs, min, max, floor, pow, sqrt, hypot, sin, cos, exp, atan2, PI. paint(color, { grain: 14 }) is grainier; for real film grain also add chance() to the tone, more of it where it is bright. It is called about 4 million times, so keep it to a few noise calls. CSS and SVG work too, but slow gradients show steps there. No network.

Shapes that work: mountains are ridged noise, 1 - abs(2 * noise - 1), in 4 to 6 ranges with haze between them. Cloth is a wave of layered noise, lit on one side of each fold. Water repeats what is above it, stretched and broken by noise that gets finer toward the horizon. Fog is mix toward the haze color by layered(x * 1.5, y * 4). A light is exp(-distance * k), twice: a small bright one and a wide faint one.

Two examples. Learn from how they are made, and draw something else. The first, a moon over still water:

<script>
const night = rgb("#05070c"), haze = rgb("#2c3a4c"), far = rgb("#0c121b"), moon = rgb("#e9e4d6");
const air = y => mix(night, haze, pow(clamp(y / 0.6), 2.2));
paint((x, y, e) => {
  const shore = 0.6 - 0.05 * layered(x * 2.2 + 4, 1, 5);
  if (y < 0.6) {
    const away = hypot(x - wide * 0.7, y - 0.27);
    const lit = mix(add(air(y), [150, 160, 180], exp(-away * 7) * 0.2), moon, smooth(0.03 + e, 0.03 - e, away));
    return mix(lit, far, smooth(shore - e, shore + e * 2, y));
  }
  const down = y - 0.6, fine = 6 + 60 * exp(-down * 9);
  const broken = (noise(x * fine * 0.35, down * fine * 5) - 0.5) * (0.02 + down * 0.16);
  const path = exp(-pow((x - wide * 0.7 + broken * 3) / (0.03 + down * 0.16), 2)) * (0.25 + 0.75 * noise(x * fine * 0.5, down * fine * 6));
  const water = mix(air(0.6 - down * 1.1), night, 0.45 + down * 0.6);
  return add(water, [170, 165, 150], path * 0.55 * (1 - down));
});
</script>

The second, light on black and white film:

<script>
// Light on dark folds, soft on one side and sharp on the other, on grainy film.
paint((x, y) => {
  const bend = layered(x * 0.8 + 2, y * 0.9 + 5, 2) - 0.5;
  const fold = sin(x * 1.9 - y * 2.6 + bend * 7 + 0.6) * 0.5 + 0.5;
  // A low swell along the bottom, and a narrow blade falling out of the top right.
  const swell = y - 1.03 + 0.2 * exp(-pow((x - wide * 0.4) / 0.36, 2)) - 0.05 * sin(x * 2.4 + 5) + bend * 0.16;
  const blade = x - wide * 0.86 - 0.62 * y * y - 0.1 * y + bend * 0.12;
  const tone = 0.05 + 0.1 * pow(fold, 2)
    + 0.62 * smooth(-0.16, 0.1, swell)
    + 0.6 * smooth(-0.035, 0.03, blade) * exp(-max(0, blade) * 9) * smooth(0.75, 0.1, y);
  const speck = (chance(floor(x * 1500), floor(y * 1500)) - 0.5) * (0.035 + tone * 0.26);
  const gray = (tone + speck) * 255;
  return [gray, gray, gray + 1];
}, { grain: 12 });
</script>
