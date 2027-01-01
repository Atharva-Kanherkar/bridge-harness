import type { CSSProperties } from "react";

const SIZE = 200;
let made: CSSProperties | undefined;

/** A fine grain over the light, so that its soft colors show no bands. Made once. */
export function grain(): CSSProperties {
  if (made) return made;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = SIZE;
  const pen = canvas.getContext("2d");
  if (!pen) return (made = {});
  const sharp = window.devicePixelRatio >= 1.5;
  const noise = pen.createImageData(SIZE, SIZE);
  for (let at = 0; at < noise.data.length; at += 4) {
    const value = Math.random() + Math.random() - 1;
    noise.data.fill(value > 0 ? 255 : 0, at, at + 3);
    noise.data[at + 3] = Math.abs(value) * (sharp ? 34 : 20);
  }
  pen.putImageData(noise, 0, 0);
  return (made = { backgroundImage: `url(${canvas.toDataURL()})`, backgroundSize: sharp ? SIZE / 2 : SIZE });
}
