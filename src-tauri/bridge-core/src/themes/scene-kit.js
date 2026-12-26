// What a scene can draw with. Runs before the scene, only while it is pictured.
// `paint` asks for the color of each point, so a scene is one function; it adds
// the grain that keeps slow gradients from showing steps, or as much of it as
// `grain` says: 6 is not seen, 60 looks like film.
(() => {
const { abs, min, max, floor, pow, sqrt, hypot, sin, cos, exp, atan2, PI } = Math;
const wide = innerWidth / innerHeight;
const clamp = value => (value < 0 ? 0 : value > 1 ? 1 : value);
const smooth = (from, to, value) => { const t = clamp((value - from) / (to - from)); return t * t * (3 - 2 * t); };
const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const add = (a, b, t = 1) => [a[0] + b[0] * t, a[1] + b[1] * t, a[2] + b[2] * t];
const rgb = hex => [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16));
const chance = (() => {
  const numbers = new Float32Array(65536);
  for (let index = 0, seed = 12345; index < numbers.length; index += 1) numbers[index] = (seed = (seed * 48271) % 2147483647) / 2147483647;
  return (i, j = 0) => numbers[(i * 73 + j * 4211 + ((i * j) & 255) * 17) & 65535];
})();
function noise(x, y = 0) {
  const i = floor(x), j = floor(y), ease = t => t * t * t * (t * (t * 6 - 15) + 10);
  const u = ease(x - i), v = ease(y - j), a = chance(i, j), b = chance(i + 1, j), c = chance(i, j + 1), d = chance(i + 1, j + 1);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}
function layered(x, y = 0, octaves = 4) {
  let sum = 0, weight = 0.5, total = 0;
  for (; octaves > 0; octaves -= 1) { sum += weight * noise(x, y); total += weight; weight *= 0.5; x = x * 2.03 + 17.1; y = y * 2.03 + 9.2; }
  return sum / total;
}
function paint(color, { grain: strength = 6 } = {}) {
  const canvas = document.createElement("canvas");
  const width = canvas.width = Math.round(innerWidth * devicePixelRatio), height = canvas.height = Math.round(innerHeight * devicePixelRatio);
  canvas.style.cssText = "position:fixed;inset:0;width:100%;height:100%";
  const context = canvas.getContext("2d"), image = context.createImageData(width, height), data = image.data;
  for (let row = 0, place = 0, seed = 7; row < height; row += 1) {
    for (let column = 0; column < width; column += 1) {
      const point = color(column / height, row / height, 0.9 / height);
      seed = (seed * 16807) % 2147483647;
      const grain = (seed / 2147483647 - 0.5) * strength;
      data[place++] = point[0] + grain; data[place++] = point[1] + grain; data[place++] = point[2] + grain; data[place++] = 255;
    }
  }
  context.putImageData(image, 0, 0);
  (document.body ?? document.documentElement).append(canvas);
}
// As properties and not as names of their own, so a scene may use the same names.
Object.assign(window, { abs, min, max, floor, pow, sqrt, hypot, sin, cos, exp, atan2, PI, wide, clamp, smooth, mix, add, rgb, chance, noise, layered, paint });
})();
