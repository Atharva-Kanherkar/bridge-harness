#!/usr/bin/env node
// Puts the films `steady.mjs --record` made of both sides next to each other,
// each as an MP4 and as a GIF small enough for a pull request.
//
//   node scripts/bench/chat-switch/films.mjs <films dir> <out dir>

import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const [films, out] = process.argv.slice(2).map(path => resolve(path));
mkdirSync(out, { recursive: true });
const cutsOf = side => readdirSync(films).filter(name => name.startsWith(`${side}-`) && name.endsWith(".json")).flatMap(name => JSON.parse(readFileSync(join(films, name), "utf8")));
const ffmpeg = (...args) => execFileSync("ffmpeg", ["-y", "-loglevel", "error", ...args], { stdio: "inherit" });

const before = cutsOf("base");
for (const cut of cutsOf("head")) {
  const other = before.find(item => item.name === cut.name);
  if (!other) { console.log(`no film of ${cut.name} before the change`); continue; }
  const seconds = Math.min(cut.seconds, other.seconds);
  const input = [other, cut].flatMap(item => ["-ss", item.startSeconds.toFixed(2), "-t", seconds.toFixed(2), "-i", join(films, item.file)]);
  const mp4 = join(out, `${cut.name}.mp4`);
  ffmpeg(...input, "-filter_complex", "[0:v]fps=15,pad=iw+10:ih:0:0:gray[a];[1:v]fps=15[b];[a][b]hstack=inputs=2:shortest=1,pad=ceil(iw/2)*2:ceil(ih/2)*2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "23", mp4);
  ffmpeg("-i", mp4, "-vf", "fps=10,scale=1300:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=96[p];[b][p]paletteuse=dither=none", join(out, `${cut.name}.gif`));
  console.log(`${cut.name}: ${seconds.toFixed(1)} s`);
}
