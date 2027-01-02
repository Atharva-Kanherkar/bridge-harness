// The pen for a sketch in a note: `sketch(title, line, s => { ... })`.
// Rust puts this file in the picture `notes_html` checks, and TypeScript puts
// it in the block in the app, on a shared page and in an export, so all of
// them draw the same. `notes/sketch-guide.md` is what an agent reads about it.
//
// The ink line follows roughjs (MIT, Preet Shihn): each stroke is drawn twice,
// with a small random drift. The drift comes from the stroke itself, so a
// picture never changes between two openings.
(() => {
  "use strict";
  const WIDTH = 592;
  /** Smallest picture width that keeps its 12.5 px text at 9 px. */
  const LEAST_WIDTH = 427;
  const GAP = 5;
  const LINE = { h: 22, s: 17, n: 19 };
  const TONES = ["card", "tint", "accent"];
  const FONTS = ['600 18px "Bridge Sketch"', 'italic 500 15px "Bridge Sketch"'];

  const esc = value => String(value).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const num = value => Math.round(value * 10) / 10;
  const lines = value => (value === undefined || value === null || value === "" ? [] : String(value).split("\n"));

  function randomFrom(text) {
    let seed = 7;
    for (const char of text) seed = (Math.imul(seed, 31) + char.codePointAt(0)) | 0;
    seed = (seed >>> 1) | 1;
    return () => {
      seed = Math.imul(48271, seed) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
  }

  /** `path` (absolute M, L, H, V, Q and Z) as hand-drawn strokes, moved by dx, dy. */
  function ink(path, rough, dx = 0, dy = 0) {
    const random = randomFrom(`${path} ${dx} ${dy}`);
    const drift = (size, by = rough) => by * (random() * 2 - 1) * size;
    const out = [];
    const put = (command, ...points) => out.push(command + points.map(num).join(" "));
    const line = (x1, y1, x2, y2) => {
      const length = Math.hypot(x2 - x1, y2 - y1);
      const calm = rough * (length < 200 ? 1 : length > 500 ? 0.4 : 1.2333 - length * 0.0016668);
      const reach = Math.min(2, length / 10);
      const middle = 0.2 + random() * 0.2;
      const bowX = drift((1.1 * 2 * (y2 - y1)) / 200, calm);
      const bowY = drift((1.1 * 2 * (x1 - x2)) / 200, calm);
      for (const size of [reach, reach / 2]) {
        const d = () => drift(size, calm);
        put("M", x1 + d(), y1 + d());
        put("C", bowX + x1 + (x2 - x1) * middle + d(), bowY + y1 + (y2 - y1) * middle + d(), bowX + x1 + 2 * (x2 - x1) * middle + d(), bowY + y1 + 2 * (y2 - y1) * middle + d(), x2 + d(), y2 + d());
      }
    };
    const curve = (x1, y1, cx, cy, x2, y2) => {
      const ax = x1 + ((cx - x1) * 2) / 3, ay = y1 + ((cy - y1) * 2) / 3;
      const bx = x2 + ((cx - x2) * 2) / 3, by = y2 + ((cy - y2) * 2) / 3;
      for (const size of [2, 2.3]) {
        const first = size === 2;
        const d = () => drift(size);
        put("M", first ? x1 : x1 + drift(2), first ? y1 : y1 + drift(2));
        put("C", ax + d(), ay + d(), bx + d(), by + d(), first ? x2 : x2 + d(), first ? y2 : y2 + d());
      }
    };
    let x = 0, y = 0, startX = 0, startY = 0;
    for (const [, command, rest] of path.matchAll(/([MLHVQZ])([^MLHVQZ]*)/g)) {
      const n = rest.trim().split(/[\s,]+/).map(Number);
      let to = null;
      if (command === "M") [x, y, startX, startY] = [n[0] + dx, n[1] + dy, n[0] + dx, n[1] + dy];
      else if (command === "L") to = [n[0] + dx, n[1] + dy];
      else if (command === "H") to = [n[0] + dx, y];
      else if (command === "V") to = [x, n[0] + dy];
      else if (command === "Z") to = [startX, startY];
      else {
        curve(x, y, n[0] + dx, n[1] + dy, n[2] + dx, n[3] + dy);
        [x, y] = [n[2] + dx, n[3] + dy];
      }
      if (to && (to[0] !== x || to[1] !== y)) line(x, y, ...to);
      if (to) [x, y] = to;
    }
    return out.join("");
  }

  const stroke = (path, { tone = "ink", rough = 0.6, x = 0, y = 0, dashed = false } = {}) =>
    `<path class="sk-${tone}" d="${ink(path, rough, x, y)}"${dashed ? ' stroke-dasharray="7 6"' : ""}/>`;
  const round = (x, y, w, h, r) =>
    `M${x + r} ${y}H${x + w - r}Q${x + w} ${y} ${x + w} ${y + r}V${y + h - r}Q${x + w} ${y + h} ${x + w - r} ${y + h}H${x + r}Q${x} ${y + h} ${x} ${y + h - r}V${y + r}Q${x} ${y} ${x + r} ${y}Z`;
  const circle = (x, y, r) => `M${x} ${y - r}Q${x + r} ${y - r} ${x + r} ${y}Q${x + r} ${y + r} ${x} ${y + r}Q${x - r} ${y + r} ${x - r} ${y}Q${x - r} ${y - r} ${x} ${y - r}Z`;

  // Each icon is 36 by 34: what is filled, what is drawn, and its dots.
  const ICONS = {
    person: [circle(18, 9, 8.5), "M5 34Q6 20 18 20Q30 20 31 34"],
    laptop: [round(4, 3, 28, 20, 3), "M0 31H36L32 24H4Z"],
    phone: [round(9, 0, 18, 34, 4), "M15 28H21"],
    server: [round(2, 0, 32, 10, 2) + round(2, 12, 32, 10, 2) + round(2, 24, 32, 10, 2), "", [[8, 5], [8, 17], [8, 29]]],
    database: ["M4 6Q18 -4 32 6V28Q18 38 4 28Z", "M4 6Q18 16 32 6M4 17Q18 27 32 17"],
    lock: [round(4, 14, 28, 20, 3), "M9 14V9Q18 -5 27 9V14", [[18, 24]]],
    key: [circle(8, 16, 7.5), "M16 16H35V23M28 16V22"],
    cloud: ["M8 29Q-3 28 2 19Q4 13 10 14Q15 1 25 9Q30 12 30 16Q39 18 35 26Q33 29 29 29Z", ""],
    mail: [round(0, 5, 36, 25, 3), "M1 7L18 20L35 7"],
    file: ["M6 0H23L31 8V34H6Z", "M23 0V8H31M11 16H26M11 23H22"],
    clock: [circle(18, 17, 16), "M18 8V17L25 21"],
    globe: [circle(18, 17, 16), "M2 17H34M18 1Q4 17 18 33M18 1Q32 17 18 33"],
    code: ["", "M11 7L1 17L11 27M25 7L35 17L25 27M21 4L15 30"],
    message: ["M0 2H36V24H15L8 32V24H0Z", "M7 10H29M7 17H22"],
  };
  const icon = (name, x, y) => {
    const [filled, drawn, dots = []] = ICONS[name];
    return (filled ? `<path class="sk-fill-tint" d="${filled}" transform="translate(${num(x)} ${num(y)})"/>` : "")
      + stroke(filled + drawn, { x, y })
      + dots.map(([cx, cy]) => `<circle class="sk-dot" cx="${num(x + cx)}" cy="${num(y + cy)}" r="1.9"/>`).join("");
  };

  const inside = (a, b) => a.w * a.h < b.w * b.h && a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w && a.y + a.h <= b.y + b.h;
  const hits = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  const holds = (box, p) => p.x > box.x && p.x < box.x + box.w && p.y > box.y && p.y < box.y + box.h;
  const grown = (b, by) => ({ x: b.x - by, y: b.y - by, w: b.w + 2 * by, h: b.h + 2 * by });

  /** Where an arrow between two boxes starts and ends. Of the `count` arrows
   *  between one pair this is number `index`; they run side by side. */
  function ends(a, b, index, count) {
    const shared = (from, size) => [Math.max(a[from], b[from]), Math.min(a[from] + a[size], b[from] + b[size])];
    const right = b.x >= a.x, below = b.y >= a.y;
    const across = right ? [a.x + a.w + GAP, b.x - GAP] : [a.x - GAP, b.x + b.w + GAP];
    const along = below ? [a.y + a.h + GAP, b.y - GAP] : [a.y - GAP, b.y + b.h + GAP];
    const wide = right ? across[1] - across[0] : across[0] - across[1];
    const high = below ? along[1] - along[0] : along[0] - along[1];
    const part = (index + 1) / (count + 1);
    const [y1, y2] = shared("y", "h"), [x1, x2] = shared("x", "w");
    if (y2 - y1 > 12) {
      const y = y1 + (y2 - y1) * part;
      return { x1: across[0], y1: y, x2: across[1], y2: y, room: wide };
    }
    if (x2 - x1 > 12) {
      const x = x1 + (x2 - x1) * part;
      return { x1: x, y1: along[0], x2: x, y2: along[1], room: high };
    }
    // Slanted: each end leans toward the other box, clear of a straight arrow in the middle of the side.
    const aside = (index - (count - 1) / 2) * 28;
    const on = (start, size, share) => Math.min(start + size - 8, Math.max(start + 8, start + size * share + aside));
    if (wide >= 32) {
      const lean = below ? 0.25 : -0.25;
      return { x1: across[0], y1: on(a.y, a.h, 0.5 + lean), x2: across[1], y2: on(b.y, b.h, 0.5 - lean), room: wide };
    }
    const lean = right ? 0.25 : -0.25;
    return { x1: on(a.x, a.w, 0.5 + lean), y1: along[0], x2: on(b.x, b.w, 0.5 - lean), y2: along[1], room: high, steep: true };
  }

  const at = (w, t) => ({
    x: (1 - t) ** 2 * w.x1 + 2 * (1 - t) * t * w.cx + t * t * w.x2,
    y: (1 - t) ** 2 * w.y1 + 2 * (1 - t) * t * w.cy + t * t * w.y2,
  });

  function sketch(title, line, draw) {
    const here = document.currentScript;
    const problems = [];
    const say = text => {
      if (!problems.includes(text)) problems.push(text);
    };
    const boxes = [], arrows = [], words = [];
    let boxArt = "", markArt = "", top = Infinity, bottom = 0;

    const text = (x, y, value, kind, { align = "start", tone = "", owner = null, of = "text", upright = false } = {}) => {
      const art = lines(value).map((part, i) => {
        words.push({ value: part, owner, of, upright });
        return `<text class="sk-${kind}${tone ? ` sk-${tone}` : ""}" x="${num(x)}" y="${num(y + i * LINE[kind])}" text-anchor="${align}">${esc(part)}</text>`;
      }).join("");
      if (art) [top, bottom] = [Math.min(top, y - 16), Math.max(bottom, y + (lines(value).length - 1) * LINE[kind] + 6)];
      return art;
    };
    const tone = (value, allowed, what) => {
      if (value === undefined || allowed.includes(value)) return value;
      say(`no tone "${value}" for ${what}; there is ${allowed.map(name => `"${name}"`).join(" and ")}`);
      return undefined;
    };
    const numbers = (what, ...values) => {
      const fine = values.every(Number.isFinite);
      if (!fine) say(`${what} needs numbers for its place${values.length > 2 ? " and size" : ""}`);
      return fine;
    };

    const s = {
      box(x, y, w, h, options = {}) {
        const { title: head, text: body, icon: mark, tone: fill, dashed = false, top: high = false } = options ?? {};
        const name = lines(head ?? body).join(" ") || "a box without words";
        const box = { x, y, w, h, name, text: lines(body).join(" ") };
        if (!numbers(`"${name}"`, x, y, w, h)) return box;
        boxes.push(box);
        [top, bottom] = [Math.min(top, y), Math.max(bottom, y + h)];
        const shape = round(x, y, w, h, Math.min(13, w / 2, h / 2));
        boxArt += `<path class="sk-fill-${tone(fill, TONES, `"${name}"`) ?? "card"}" d="${shape}"/>${stroke(shape, { rough: 0.9, dashed })}`;
        const known = mark !== undefined && Object.hasOwn(ICONS, mark);
        if (mark !== undefined && !known) say(`no icon "${mark}"; there is ${Object.keys(ICONS).join(", ")}`);
        const spoken = lines(head).length * LINE.h + lines(body).length * LINE.s;
        // A tight box keeps a smaller gap under its icon.
        const mast = known ? (spoken + 52 > h ? 38 : 42) : 0;
        const tall = mast + spoken;
        if (tall + 6 > h) say(`"${name}" is ${h} tall; its words need ${tall + 16} or more`);
        let next = y + (high ? 12 : Math.max(3, (h - tall) / 2));
        if (known) {
          boxArt += icon(mark, x + w / 2 - 18, next);
          next += mast;
        }
        boxArt += text(x + w / 2, next + 16, head, "h", { align: "middle", owner: box });
        next += lines(head).length * LINE.h;
        boxArt += text(x + w / 2, next + 13, body, "s", { align: "middle", owner: box });
        return box;
      },
      arrow(from, to, options = {}) {
        if (!boxes.includes(from) || !boxes.includes(to) || from === to) {
          say("an arrow joins two different boxes that s.box returned");
          return;
        }
        arrows.push({ from, to, ...options, tone: tone(options?.tone, ["accent"], `the arrow from "${from.name}" to "${to.name}"`) });
      },
      note(x, y, value, options = {}) {
        if (!numbers(`the note "${value}"`, x, y)) return;
        const accent = tone(options?.tone, ["accent"], `the note "${value}"`);
        markArt += text(x, y, value, "n", { align: ["middle", "end"].includes(options?.align) ? options.align : "start", tone: accent ? "said" : "quiet" });
      },
      heading(x, y, value) {
        if (numbers(`the heading "${value}"`, x, y)) markArt += text(x, y, value, "h");
      },
      tick(x, y) {
        if (numbers("a tick", x, y)) markArt += stroke("M-7 0L-2 6L8 -7", { tone: "good", rough: 0.4, x, y });
      },
      cross(x, y) {
        if (numbers("a cross", x, y)) markArt += stroke("M-7 -7L7 7M7 -7L-7 7", { tone: "mark", rough: 0.4, x, y });
      },
    };
    draw(s);

    let arrowArt = "";
    for (const arrow of arrows) {
      const { from, to } = arrow;
      const name = `the arrow from "${from.name}" to "${to.name}"`;
      const pair = arrows.filter(other => (other.from === from && other.to === to) || (other.from === to && other.to === from));
      const way = ends(from, to, pair.indexOf(arrow), pair.length);
      const length = Math.hypot(way.x2 - way.x1, way.y2 - way.y1) || 1;
      const bend = way.x1 === way.x2 || way.y1 === way.y2 ? 0 : 8;
      way.cx = (way.x1 + way.x2) / 2 - ((way.y2 - way.y1) / length) * bend;
      way.cy = (way.y1 + way.y2) / 2 + ((way.x2 - way.x1) / length) * bend;
      Object.assign(arrow, { way, name });
      if (inside(from, to) || inside(to, from)) say(`${name} joins a box to the box around it; join boxes that are side by side`);
      else if (way.room < 20) say(`${name} has no room; leave 32 or more between the boxes`);
      const tip = (x, y, fromX, fromY) => {
        const angle = Math.atan2(y - fromY, x - fromX);
        const barb = turn => `${num(x - 11 * Math.cos(angle + turn))} ${num(y - 11 * Math.sin(angle + turn))}`;
        return stroke(`M${barb(0.5)}L${num(x)} ${num(y)}L${barb(-0.5)}`, { tone: arrow.tone ? "mark" : "ink", rough: 0.4 });
      };
      arrowArt += stroke(`M${num(way.x1)} ${num(way.y1)}${bend ? `Q${num(way.cx)} ${num(way.cy)}` : "L"} ${num(way.x2)} ${num(way.y2)}`, { tone: arrow.tone ? "mark" : "ink", rough: 1, dashed: arrow.dashed === true });
      arrowArt += tip(way.x2, way.y2, way.cx, way.cy) + (arrow.both === true ? tip(way.x1, way.y1, way.cx, way.cy) : "");
      bottom = Math.max(bottom, way.y1, way.y2);
      const count = lines(arrow.label).length;
      if (count > 0) {
        const middle = at(way, 0.5), look = { tone: arrow.tone ? "said" : "quiet", of: name, upright: way.x1 === way.x2 };
        const half = ((count - 1) * LINE.n) / 2;
        if (way.x1 === way.x2) markArt += text(middle.x + 9, middle.y + 5 - half, arrow.label, "n", look);
        else if (bend === 0) markArt += text(middle.x, middle.y - 9 - 2 * half, arrow.label, "n", { ...look, align: "middle" });
        else if (pair.length === 1) markArt += text(middle.x, middle.y + 5 - half, arrow.label, "n", { ...look, align: "middle" });
        else {
          // Of two slanted arrows side by side, each has its words on its free side.
          const rises = way.steep || (way.x2 - way.x1) * (way.y2 - way.y1) < 0;
          const left = (pair.indexOf(arrow) === 0) === rises;
          markArt += text(middle.x + (left ? -9 : 9), middle.y + 5 - half, arrow.label, "n", { ...look, align: left ? "end" : "start" });
        }
      }
    }

    // As tall as what is drawn.
    const from = Math.floor(top === Infinity ? 0 : top) - 4;
    const tall = Math.max(1, Math.ceil(bottom) + 8 - from);
    const marks = words.filter(word => !word.owner && word.of === "text").map(word => word.value);
    const shown = boxes.map(box => [box.name, box.text].filter(Boolean).join(": "))
      .concat(arrows.map(({ from, to, label, both }) => `${from.name} ${both === true ? "and" : "to"} ${to.name}${label ? `: ${lines(label).join(" ")}` : ""}`))
      .concat(marks);
    const page = document.createElement("div");
    page.className = "sk-paper";
    page.innerHTML = `<h2>${esc(title)}</h2>${line ? `<p>${esc(line)}</p>` : ""}<div class="sk-wide"><svg viewBox="-3 ${from} ${WIDTH + 6} ${tall}" role="img" aria-label="${esc(shown.join(". "))}">${boxArt}${arrowArt}${markArt}</svg></div>`;
    page.querySelector("svg").style.minWidth = `${LEAST_WIDTH}px`;
    if (here?.isConnected && document.body?.contains(here)) here.before(page);
    else (document.body ?? document.documentElement).append(page);

    const record = {
      title: String(title), line: String(line ?? ""), width: WIDTH, height: tall, problems,
      boxes: boxes.map(({ x, y, w, h, name, text: body }, i) => ({ x, y, w, h, name, text: body, inside: boxes.findIndex((other, j) => j !== i && inside(boxes[i], other)) })),
      arrows: arrows.map(({ from, to, label, tone: color, both }) => ({ from: boxes.indexOf(from), to: boxes.indexOf(to), label: lines(label).join(" "), both: both === true, accent: color === "accent" })),
      marks,
      accents: page.querySelectorAll(".sk-fill-accent").length + arrows.filter(arrow => arrow.tone).length,
    };
    sketch.made.push(record);

    if (arrows.length === 0 && boxes.length === 0) say("nothing is drawn; add boxes with s.box and join them with s.arrow");
    if (record.accents > 2) say(`${record.accents} boxes and arrows have the accent; keep it on the one thing to remember, and at most its arrow`);
    for (const mark of marks) if (/[\u2500-\u257f\u25b2\u25b6\u25ba\u25bc\u25c0\u25c4]/.test(mark)) say(`"${mark}" draws a line with characters; give each step its own box and join them with s.arrow`);
    boxes.forEach((a, i) => {
      if (a.x < 0 || a.x + a.w > WIDTH) say(`"${a.name}" is outside the picture, which is ${WIDTH} wide`);
      for (const b of boxes) if (inside(a, b) && !inside(grown(a, 6), b)) say(`"${a.name}" touches the edge of "${b.name}" around it; leave 12 or more`);
      for (const b of boxes.slice(i + 1)) if (hits(a, b) && !inside(a, b) && !inside(b, a)) say(`"${a.name}" and "${b.name}" overlap; move them apart`);
    });
    const points = arrow => Array.from({ length: 19 }, (_, i) => at(arrow.way, (i + 1) / 20));
    arrows.forEach((arrow, i) => {
      const own = points(arrow);
      for (const box of boxes) {
        if (box === arrow.from || box === arrow.to || inside(arrow.from, box) || inside(arrow.to, box) || inside(box, arrow.from) || inside(box, arrow.to)) continue;
        if (own.some(point => holds(box, point))) say(`${arrow.name} runs through "${box.name}"; move that box out of the way`);
      }
      for (const other of arrows.slice(i + 1)) {
        const theirs = points(other);
        const close = (from, to) => from.filter(p => to.some(q => Math.hypot(p.x - q.x, p.y - q.y) < 7)).length;
        if (Math.max(close(own, theirs), close(theirs, own)) > 9) say(`${arrow.name} and ${other.name} lie on top of each other; move a box, or join them in a chain`);
      }
    });

    // Words are measured in the font they are drawn in, so after it has loaded.
    sketch.checked = Promise.allSettled([sketch.checked, ...FONTS.map(font => document.fonts?.load(font))]).then(() => {
      const drawn = [...page.querySelectorAll("text")].map(node => {
        const b = node.getBBox();
        return { x: b.x, y: b.y + 3, w: b.width, h: b.height - 6 };
      });
      // The art is joined boxes first, then arrows, then marks, and `words` must be read in that order.
      const order = [...words.filter(word => word.owner), ...words.filter(word => !word.owner && word.of === "text"), ...words.filter(word => word.of !== "text")];
      const seen = order.map((word, i) => ({ ...word, box: drawn[i] }));
      seen.forEach((word, i) => {
        const { value, owner, box } = word;
        // Words that touch the sides of their box read as a mistake.
        const room = owner ? grown(owner, -6) : { x: 0, w: WIDTH };
        const over = Math.ceil(Math.max(room.x - box.x, box.x + box.w - room.x - room.w));
        // An italic letter leans a pixel or two out of its place.
        if (over > 2) say(owner ? `the words "${value}" touch the sides of "${owner.name}"; make that box ${Math.ceil(box.w) + 16} wide or break the line with \\n` : `"${value}" leaves the picture by ${over} px; move it or break the line with \\n`);
        const label = word.of !== "text";
        for (const other of boxes) {
          // The paper behind a label wipes out the line it touches.
          if (other === owner || (owner && inside(owner, other)) || !hits(label ? grown(box, 5) : box, other)) continue;
          if (!owner && !label && inside(box, other)) continue;
          if (owner && !inside(other, owner)) continue;
          if (owner) say(`"${other.name}" covers the words "${value}" of "${owner.name}"; use top: true and start the inner boxes lower`);
          else if (label && !arrows.some(arrow => arrow.name === word.of && (arrow.from === other || arrow.to === other))) say(`the label "${value}" touches "${other.name}"; move that box away from ${word.of}`);
          else if (label) say(`the label "${value}" runs into "${other.name}"; ${word.upright ? "leave 40 or more between the boxes" : `leave ${Math.ceil(box.w) + 16} or more between the boxes, or shorten it`}`);
          else say(`"${value}" runs into "${other.name}"; move it`);
        }
        for (const other of seen.slice(i + 1)) if (hits(box, other.box)) say(`"${value}" and "${other.value}" are on top of each other`);
        for (const arrow of arrows) {
          // An arrow into a box that holds others may cross its words; through any other box it is already said.
          const enters = owner && (inside(arrow.from, owner) || inside(arrow.to, owner));
          if ((owner ? !enters : arrow.name === word.of) || !points(arrow).some(point => holds(grown(box, -2), point))) continue;
          say(`${arrow.name} runs through the words "${value}"; ${owner ? "let it enter that box from another side" : "move them"}`);
        }
      });
      for (const problem of problems) console.error(`sketch: ${problem}`);
    });
  }
  /** What each sketch on the page holds, for the evals. */
  sketch.made = [];
  /** Settles when every sketch has been checked. */
  sketch.checked = Promise.resolve();
  window.sketch = sketch;
})();
