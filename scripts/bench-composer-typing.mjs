#!/usr/bin/env node
// Times keystrokes in the chat composer under load, in headless Chrome.
//
//   bun run build && bunx vite preview --port 4173 --strictPort &
//   node scripts/bench-composer-typing.mjs [--url http://127.0.0.1:4173] [--load chats:40,running:6,turns:300] [--chars 60] [--gap 80] [--profile out.cpuprofile]
//
// It opens the browser mock with `?mockLoad=...` (src/api.ts: a sidebar of
// chats, several streaming, a long transcript in "Load chat 1"), opens that
// chat, and types `--chars` characters `--gap` ms apart through the browser's
// real input pipeline. Each keystroke's latency is the Event Timing API's
// duration for its interaction: from the key press to the next paint. It
// prints p50, p95 and max per run as JSON. With `drafts:N` in the load the chat
// proposes N themes while the typing goes on, and every card must be there, in
// order, at the end. Use a production build: React's
// development build is several times slower and measures the wrong thing.
// `--profile` also saves a CPU profile of the typing, for Chrome DevTools;
// build with `--minify false` to keep the function names readable.

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function parseArgs(argv) {
  const options = { url: "http://127.0.0.1:4173", load: "chats:40,running:6,turns:300", chars: 60, gap: 80, chrome: process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", port: 9339, profile: "" };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--") continue;
    const key = flag.replace(/^--/, "");
    if (!(key in options)) throw new Error(`unknown argument ${flag}`);
    const value = argv[++index];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    options[key] = typeof options[key] === "number" ? Number(value) : value;
  }
  return options;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function connect(port) {
  // A runner's first Chrome launch can take well over 10 s.
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = targets.find(target => target.type === "page");
      if (page) {
        const socket = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
        let id = 0;
        const pending = new Map();
        socket.onmessage = message => {
          const data = JSON.parse(message.data);
          const waiter = pending.get(data.id);
          if (!waiter) return;
          pending.delete(data.id);
          if (data.error) waiter.reject(new Error(data.error.message));
          else waiter.resolve(data.result);
        };
        const send = (method, params = {}) => new Promise((resolve, reject) => {
          const next = ++id;
          pending.set(next, { resolve, reject });
          socket.send(JSON.stringify({ id: next, method, params }));
        });
        return { send, close: () => socket.close() };
      }
    } catch { /* not up yet */ }
    await sleep(200);
  }
  throw new Error(`Chrome did not open a debugging port on ${port}`);
}

export function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = quantile => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(quantile * sorted.length))] : null;
  return { count: sorted.length, p50: at(0.5), p95: at(0.95), max: sorted.at(-1) ?? null };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const profile = mkdtempSync(join(tmpdir(), "bridge-typing-bench-"));
  const chrome = spawn(options.chrome, [
    "--headless=new", `--remote-debugging-port=${options.port}`, `--user-data-dir=${profile}`,
    "--no-first-run", "--no-default-browser-check", "--window-size=1440,900", "about:blank",
  ], { stdio: "ignore" });
  try {
    const { send, close } = await connect(options.port);
    const evaluate = async expression => {
      const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
      return result.result.value;
    };
    const waitFor = async (expression, label, timeout = 20_000) => {
      const started = Date.now();
      while (Date.now() - started < timeout) {
        if (await evaluate(expression)) return;
        await sleep(100);
      }
      throw new Error(`timed out waiting for ${label}`);
    };
    await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false });
    await send("Page.enable");
    await send("Page.navigate", { url: `${options.url}/?mockLoad=${options.load}` });
    await waitFor(`document.readyState === "complete" && !!document.querySelector("textarea")`, "the app");
    await sleep(800);
    // First boot asks for chat defaults; take the recommended ones.
    await evaluate(`[...document.querySelectorAll("button")].find(b => b.textContent === "Use recommended defaults")?.click(), true`);
    await waitFor(`[...document.querySelectorAll("button")].some(b => (b.dataset.tip ?? b.textContent ?? "").includes("Load chat 1"))`, "the load chats in the sidebar");
    await evaluate(`[...document.querySelectorAll("button")].find(b => (b.dataset.tip ?? b.textContent ?? "").includes("Load chat 1")).click(), true`);
    await waitFor(`[...document.querySelectorAll("textarea")].some(t => /^(Message Bridge|Send a follow-up)/.test(t.placeholder))`, "the chat composer");
    // Let the long transcript paint and settle before typing.
    await sleep(2_500);
    await evaluate(`(() => {
      const field = [...document.querySelectorAll("textarea")].find(t => /^(Message Bridge|Send a follow-up)/.test(t.placeholder));
      field.focus();
      window.__typing = { interactions: new Map(), longTasks: 0, longTaskMs: 0 };
      new PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
          if (!entry.interactionId) continue;
          const seen = window.__typing.interactions.get(entry.interactionId);
          if (seen && seen.duration >= entry.duration) continue;
          // Where the time went: waiting for the main thread, running handlers, or drawing after them.
          window.__typing.interactions.set(entry.interactionId, {
            duration: entry.duration,
            inputDelay: entry.processingStart - entry.startTime,
            processing: entry.processingEnd - entry.processingStart,
            presentation: entry.startTime + entry.duration - entry.processingEnd,
          });
        }
      }).observe({ type: "event", durationThreshold: 16, buffered: false });
      new PerformanceObserver(list => {
        for (const entry of list.getEntries()) { window.__typing.longTasks += 1; window.__typing.longTaskMs += entry.duration; }
      }).observe({ type: "longtask" });
      // Every interaction, fast ones included: the observer above only reports those over 16 ms.
      window.__typing.count = 0;
      field.addEventListener("keydown", () => { window.__typing.count += 1; }, true);
      // The work a keystroke does before the browser may paint: from the input
      // event reaching the window to it leaving, React's synchronous render
      // (a microtask after its root listener) included.
      window.__typing.sync = [];
      let inputAt = 0;
      window.addEventListener("input", () => { inputAt = performance.now(); }, true);
      window.addEventListener("input", () => { window.__typing.sync.push(performance.now() - inputAt); });
      return true;
    })()`);
    if (options.profile) { await send("Profiler.enable"); await send("Profiler.setSamplingInterval", { interval: 200 }); await send("Profiler.start"); }
    const drafts = Number(/drafts:(\d+)/.exec(options.load)?.[1] ?? 0);
    if (drafts) await evaluate(`window.dispatchEvent(new Event("bridge.mockDrafts"))`);
    const text = "the quick brown fox jumps over the lazy dog and keeps going ";
    let typed = "";
    for (let index = 0; index < options.chars; index += 1) {
      const char = text[index % text.length];
      typed += char;
      const key = char === " " ? { key: " ", code: "Space", keyCode: 32 } : { key: char, code: `Key${char.toUpperCase()}`, keyCode: char.toUpperCase().charCodeAt(0) };
      await send("Input.dispatchKeyEvent", { type: "keyDown", text: char, unmodifiedText: char, windowsVirtualKeyCode: key.keyCode, ...key });
      await send("Input.dispatchKeyEvent", { type: "keyUp", windowsVirtualKeyCode: key.keyCode, ...key });
      await sleep(options.gap);
    }
    if (options.profile) writeFileSync(options.profile, JSON.stringify((await send("Profiler.stop")).profile));
    await sleep(1_000);
    const result = await evaluate(`(() => {
      const field = [...document.querySelectorAll("textarea")].find(t => /^(Message Bridge|Send a follow-up)/.test(t.placeholder));
      return { value: field.value, sync: window.__typing.sync, slow: [...window.__typing.interactions.values()], count: window.__typing.count, longTasks: window.__typing.longTasks, longTaskMs: Math.round(window.__typing.longTaskMs) };
    })()`);
    if (result.value !== typed) throw new Error(`the composer holds ${JSON.stringify(result.value)}, expected ${JSON.stringify(typed)}`);
    if (drafts) {
      const names = `[...document.querySelectorAll("[data-theme-draft]")].map(card => card.getAttribute("aria-label"))`;
      const expected = JSON.stringify(Array.from({ length: drafts }, (_, index) => `Theme draft Theme ${index + 1}`));
      await waitFor(`JSON.stringify(${names}) === ${JSON.stringify(expected)}`, `${drafts} drafts in order`);
    }
    // Interactions under 16 ms never reach the observer; count them as 16, the
    // threshold, so the quantiles cover every keystroke.
    const durations = result.slow.map(entry => entry.duration);
    const samples = [...durations, ...Array.from({ length: Math.max(0, result.count - durations.length) }, () => 16)];
    const mean = key => result.slow.length ? Math.round(result.slow.reduce((sum, entry) => sum + entry[key], 0) / result.slow.length * 10) / 10 : null;
    close();
    console.log(JSON.stringify({
      load: options.load, chars: options.chars, gapMs: options.gap, keystrokeMs: summarize(samples),
      syncWorkMs: Object.fromEntries(Object.entries(summarize(result.sync)).map(([key, value]) => [key, key === "count" ? value : Math.round(value * 10) / 10])),
      over16ms: durations.length, over50ms: durations.filter(ms => ms > 50).length,
      slowMeanMs: { inputDelay: mean("inputDelay"), processing: mean("processing"), presentation: mean("presentation") },
      longTasks: result.longTasks, longTaskMs: result.longTaskMs,
    }));
  } finally {
    chrome.kill();
    await sleep(300);
    rmSync(profile, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
