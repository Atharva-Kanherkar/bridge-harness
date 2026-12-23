// What the chat-switch runner and the real-browser checks share: the static
// server for the built app, the in-page instrumentation, and the writer that
// appends turns to a chat behind the daemon's back.

import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// ---------------------------------------------------------------------------
// Static server for the built app (SPA fallback to index.html).

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".json": "application/json", ".wasm": "application/wasm" };
export function serve(root, port) {
  const server = createServer((request, response) => {
    const path = decodeURIComponent(new URL(request.url, "http://x").pathname);
    let file = join(root, path);
    if (!file.startsWith(root) || !existsSync(file) || statSync(file).isDirectory()) file = join(root, "index.html");
    response.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
    createReadStream(file).pipe(response);
  });
  return new Promise(resolveServer => server.listen(port, "127.0.0.1", () => resolveServer(server)));
}

// ---------------------------------------------------------------------------
// In-page instrumentation. `open(name)` clicks the chat's sidebar row and
// resolves at the first animation frame after its newest message is in the
// document; it also reports long frames from the click until `settleMs` later.

export const PAGE_SCRIPT = `
window.__bench = {
  row(name) {
    return [...document.querySelectorAll('button[data-tip]')].find(button => (button.dataset.tip || '').startsWith('Bench ' + name + ' \\u2014'));
  },
  /** Unfold the sidebar's "Show N more" rows. */
  more() {
    const button = [...document.querySelectorAll('button')].find(item => /^Show \\d+ more$/.test((item.textContent || '').trim()));
    if (button) button.click();
    return !!button;
  },
  /** Whether the sidebar has listed its chats: all of them, or its first ones
   *  above a "Show N more". */
  listed(total) {
    const rows = this.rows().length;
    return rows >= total || (rows > 0 && [...document.querySelectorAll('button')].some(item => /^Show \\d+ more$/.test((item.textContent || '').trim())));
  },
  click(name) {
    const button = this.row(name);
    if (button) button.click();
    return !!button;
  },
  rows() {
    return [...document.querySelectorAll('button[data-tip]')].map(button => button.dataset.tip || '').filter(tip => tip.startsWith('Bench '));
  },
  /** The middle of a chat's row, on screen, for a real pointer to rest on. */
  point(name) {
    const button = this.row(name);
    if (!button) return null;
    button.scrollIntoView({ block: 'nearest', behavior: 'instant' });
    const box = button.getBoundingClientRect();
    return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) };
  },
  focus(name) {
    const button = this.row(name);
    if (button) button.focus();
    return !!button;
  },
  /** Frame times from here until \`stopFrames\`. */
  startFrames() {
    const watch = this.watch = { frames: [], on: true };
    let last = performance.now();
    const tick = () => {
      const now = performance.now();
      watch.frames.push(now - last);
      last = now;
      if (watch.on) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  },
  stopFrames() {
    this.watch.on = false;
    return { longFrames: this.watch.frames.filter(ms => ms > 1000 / 60 * 1.5).length, worstFrame: Math.round(Math.max(0, ...this.watch.frames)) };
  },
  /** Click a chat, type \`@\` as soon as it is the open one, and time the
   *  file suggestions from the click. The composer is left empty. A chat that
   *  is already open would time no switch, so it is refused. */
  mention(name, timeoutMs, settleMs) {
    const button = this.row(name);
    if (!button) return Promise.resolve({ error: 'no sidebar row for ' + name });
    if (button.getAttribute('aria-current') === 'page') return Promise.resolve({ error: name + ' is already open' });
    const type = text => {
      const box = document.querySelector('textarea');
      if (!box || box.value === text) return;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(box, text);
      box.dispatchEvent(new Event('input', { bubbles: true }));
    };
    return new Promise(resolve => {
      const t0 = performance.now();
      const finish = suggested => { type(''); setTimeout(() => resolve({ suggested }), settleMs); };
      const step = () => {
        const waited = performance.now() - t0;
        if (button.isConnected ? button.getAttribute('aria-current') === 'page' : this.row(name)?.getAttribute('aria-current') === 'page') {
          if (document.querySelector('#file-mention-listbox [role="option"]')) { finish(waited); return; }
          type('@');
        }
        if (waited > timeoutMs) { finish(null); return; }
        requestAnimationFrame(step);
      };
      button.click();
      requestAnimationFrame(step);
    });
  },
  open(name, marker, timeoutMs, settleMs) {
    const button = this.row(name);
    if (!button) return Promise.resolve({ error: 'no sidebar row for ' + name });
    return new Promise(resolve => {
      const frames = [];
      let last = performance.now();
      let watching = true;
      const tick = () => {
        const now = performance.now();
        frames.push(now - last);
        last = now;
        if (watching) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
      let dom = null;
      let shown = null;
      const finish = (extra) => {
        setTimeout(() => {
          watching = false;
          const long = frames.filter(ms => ms > 1000 / 60 * 1.5);
          resolve({ dom, shown, longFrames: long.length, worstFrame: Math.max(0, ...frames), ...extra });
        }, settleMs);
      };
      const found = () => {
        if (dom !== null) return;
        dom = performance.now() - t0;
        observer.disconnect();
        clearTimeout(timer);
        requestAnimationFrame(() => { shown = performance.now() - t0; finish({}); });
      };
      const contains = node => node && (node.nodeType === 3 ? node.data : node.textContent || '').includes(marker);
      const observer = new MutationObserver(records => {
        for (const record of records) {
          if (record.type === 'characterData' ? contains(record.target) : [...record.addedNodes].some(contains)) { found(); return; }
        }
      });
      const timer = setTimeout(() => { observer.disconnect(); finish({ timeout: true }); }, timeoutMs);
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
      const t0 = performance.now();
      button.click();
      // A cache hit commits inside the click.
      if (document.body.textContent.includes(marker)) found();
    });
  },
  /** Scroll at once. The transcript's scroller scrolls smoothly by default,
   *  which would turn every step here into an animation. */
  to(el, top) {
    el.scrollTo({ top, behavior: 'instant' });
  },
  /** The transcript's scroller: the nearest scrolling ancestor of a row. */
  scroller() {
    const row = document.querySelector('[data-row-key]');
    let el = row && row.parentElement;
    while (el && !/(auto|scroll)/.test(getComputedStyle(el).overflowY)) el = el.parentElement;
    return el;
  },
  /** Rows in the page. */
  mounted() {
    return document.querySelectorAll('[data-row-key]').length;
  },
  /** Rows the transcript holds, mounted or not. A side that mounts every row
   *  it holds (main before virtualization) says nothing, and counts them. */
  held() {
    const content = document.querySelector('[data-conversation-content]');
    const rows = content && Number(content.dataset.rows);
    return Number.isFinite(rows) && rows > 0 ? rows : this.mounted();
  },
  /** The first row the transcript holds, mounted or not. */
  headKey() {
    const content = document.querySelector('[data-conversation-content]');
    if (content && content.dataset.headKey) return content.dataset.headKey;
    const row = document.querySelector('[data-row-key]');
    return row ? row.dataset.rowKey : null;
  },
  /** The first row whose bottom is below the top of the scroller. */
  firstVisible(el) {
    const top = el.getBoundingClientRect().top;
    return [...document.querySelectorAll('[data-row-key]')].find(row => row.getBoundingClientRect().bottom > top) || null;
  },
  nodes() {
    return document.getElementsByTagName('*').length;
  },
  frames(n) {
    return new Promise(done => { const step = left => left ? requestAnimationFrame(() => step(left - 1)) : done(); step(n); });
  },
  /** Scroll to the top until the transcript holds \`target\` rows, each time
   *  waiting for the next older page to land. */
  async loadUntil(target, pageTimeoutMs = 8000) {
    const el = this.scroller();
    if (!el) return { error: 'no rows' };
    let pages = 0;
    while (this.held() < target) {
      const before = this.held();
      this.to(el, 0);
      const until = performance.now() + pageTimeoutMs;
      while (performance.now() < until && this.held() <= before) await new Promise(done => setTimeout(done, 100));
      if (this.held() <= before) break;
      pages += 1;
      await new Promise(done => setTimeout(done, 300));
    }
    await new Promise(done => setTimeout(done, 600));
    return { pages, held: this.held(), mountedAtRest: this.mounted(), nodesAtRest: this.nodes() };
  },
  /** Scroll down through the chat \`step\` pixels a frame for up to \`count\`
   *  frames, the way a fast trackpad swipe moves: how long each frame took, how
   *  many showed blank space where rows belong, and the most rows mounted. */
  async sweep(count, step) {
    const el = this.scroller();
    if (!el) return { error: 'no rows' };
    // Four screens down: below the point where nearing the top asks for the
    // next older page, so no page lands during the sweep.
    this.to(el, el.clientHeight * 4);
    await this.frames(3);
    await new Promise(done => setTimeout(done, 400));
    const box = el.getBoundingClientRect();
    const probe = [box.left + box.width / 2, box.top + box.height / 2];
    const durations = [];
    let blank = 0;
    let mountedMax = 0;
    let nodesMax = 0;
    await new Promise(resolve => {
      let last = performance.now();
      let left = count;
      const tick = () => {
        const now = performance.now();
        durations.push(now - last);
        last = now;
        const hit = document.elementFromPoint(probe[0], probe[1]);
        if (hit && hit.closest('[data-transcript-spacer]')) blank += 1;
        mountedMax = Math.max(mountedMax, this.mounted());
        if (left % 10 === 0) nodesMax = Math.max(nodesMax, this.nodes());
        left -= 1;
        const bottom = el.scrollTop >= el.scrollHeight - el.clientHeight - 1;
        if (!left || bottom) { resolve(); return; }
        this.to(el, el.scrollTop + step);
        requestAnimationFrame(tick);
      };
      this.to(el, el.scrollTop + step);
      requestAnimationFrame(tick);
    });
    durations.shift();
    const sorted = [...durations].sort((a, b) => a - b);
    const at = p => sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.ceil(p / 100 * sorted.length) - 1)] * 10) / 10 : null;
    return { frames: durations.length, frameP50: at(50), frameP95: at(95), frameMax: at(100), longFrames: durations.filter(ms => ms > 1000 / 60 * 1.5).length, blankFrames: blank, mountedMax, nodesMax };
  },
  /** Scroll to the top \`pages\` times, each time waiting for older history to
   *  land, then park about 60% of the way down and scroll by a pixel the way a
   *  reader does, so the transcript records the row they are on. */
  async parkFar(pages) {
    const el = this.scroller();
    if (!el) return { error: 'no rows with a reading key' };
    const rowsOpened = this.held();
    for (let page = 0; page < pages; page += 1) {
      const before = this.held();
      this.to(el, 0);
      const until = performance.now() + 8000;
      while (performance.now() < until && this.held() <= before) await new Promise(done => setTimeout(done, 100));
      if (this.held() <= before) break;
      await new Promise(done => setTimeout(done, 300));
    }
    this.to(el, Math.round((el.scrollHeight - el.clientHeight) * 0.6));
    await this.frames(2);
    await new Promise(done => setTimeout(done, 300));
    this.to(el, el.scrollTop + 1);
    await new Promise(done => setTimeout(done, 400));
    const target = this.firstVisible(el);
    if (!target) return { error: 'no row on screen after parking' };
    this.parked = target.dataset.rowKey;
    return { rowsOpened, rowsParked: this.held() };
  },
  /** Watch the parked row every frame for \`ms\`: how far it moves on screen
   *  while the chat grows and older turns are trimmed above it, and how long
   *  each of those frames took. */
  watchParked(ms) {
    const el = this.scroller();
    const key = this.parked;
    const offset = () => {
      const row = [...document.querySelectorAll('[data-row-key]')].find(item => item.dataset.rowKey === key);
      return row ? row.getBoundingClientRect().top - el.getBoundingClientRect().top : null;
    };
    const start = offset();
    const startFirst = this.headKey();
    const rowsBefore = this.held();
    return new Promise(resolve => {
      const t0 = performance.now();
      let last = t0;
      const durations = [];
      let maxShift = 0;
      let lost = false;
      let trimmedAt = null;
      let mountedMax = 0;
      const tick = () => {
        const now = performance.now();
        durations.push(now - last);
        last = now;
        const top = offset();
        if (top === null) lost = true;
        else maxShift = Math.max(maxShift, Math.abs(top - start));
        if (trimmedAt === null && this.headKey() !== startFirst) trimmedAt = Math.round(now - t0);
        mountedMax = Math.max(mountedMax, this.mounted());
        if (now - t0 < ms) { requestAnimationFrame(tick); return; }
        const end = offset();
        durations.shift();
        const sorted = [...durations].sort((a, b) => a - b);
        const at = p => sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.ceil(p / 100 * sorted.length) - 1)] * 10) / 10 : null;
        resolve({
          trimmed: trimmedAt !== null, trimmedAtMs: trimmedAt, rowsBefore, rowsAfter: this.held(),
          maxShiftPx: Math.round(maxShift), finalShiftPx: end === null ? null : Math.round(Math.abs(end - start)), lost,
          frameP50: at(50), frameP95: at(95), frameMax: at(100), longFrames: durations.filter(ms => ms > 1000 / 60 * 1.5).length,
          mountedMax, nodes: this.nodes(),
        });
      };
      requestAnimationFrame(tick);
    });
  },
};
true;
`;

/** Appends synthetic turns to the `busy` chat while it runs: write load on
 *  the daemon's database, the way a chat streaming in the background adds it. */
export function startWriter(dataDir, sessionId, perSecond = 20) {
  const db = new DatabaseSync(join(dataDir, "bridge.db"));
  db.exec("PRAGMA busy_timeout = 5000");
  const columns = db.prepare("PRAGMA table_info(session_entries)").all().map(row => row.name);
  const last = db.prepare("SELECT id, sequence FROM session_entries WHERE session_id=? ORDER BY sequence DESC LIMIT 1").get(sessionId);
  let parent = last?.id ?? null;
  let sequence = Number(last?.sequence ?? 0);
  const insert = db.prepare(`INSERT INTO session_entries (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`);
  const head = db.prepare("UPDATE session_heads SET active_entry_id=?, updated_at=? WHERE session_id=?");
  const timer = setInterval(() => {
    try {
      sequence += 1;
      const id = `${sessionId}-live-${sequence}`;
      const payload = JSON.stringify({ protocolVersion: 2, itemId: id, role: "assistant", status: "completed", text: `Streaming background line ${sequence}.`, providerMeta: { adapter: "claude" }, data: {} });
      const values = { id, session_id: sessionId, parent_entry_id: parent, sequence, semantic_schema_version: 1, kind: "assistant.message", payload, provider_event_id: null, context_visibility: "eligible", token_estimate: 12, created_at: new Date().toISOString() };
      insert.run(...columns.map(column => values[column] ?? null));
      head.run(id, new Date().toISOString(), sessionId);
      parent = id;
    } catch (error) {
      console.error(`writer: ${error.message}`);
    }
  }, 1000 / perSecond);
  return () => { clearInterval(timer); db.close(); };
}
