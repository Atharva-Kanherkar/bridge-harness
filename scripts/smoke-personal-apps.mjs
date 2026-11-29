// Run against `bun run dev --port 1462`, with an ordinary fresh Playwright
// profile. Optional external install: see docs/personal-apps.md.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
const { chromium, webkit } = await import(process.env.BRIDGE_PLAYWRIGHT_MODULE ?? "playwright");
const engine = process.env.BRIDGE_PREVIEW_BROWSER === "webkit" ? webkit : chromium;
const browser = await engine.launch({ headless: true });
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1200 } });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const base = process.argv[2] ?? "http://127.0.0.1:1462";
  await page.goto(base);
  await page.getByText("New chat", { exact: true }).first().click();
  // The demo chat shows the draft card first, then the saved app opened in it.
  const card = page.locator("[data-personal-app-state]").first();
  await card.waitFor();
  await card.scrollIntoViewIfNeeded();
  const app = card.locator("iframe").contentFrame().locator("iframe").contentFrame();
  await app.getByLabel("Name or email").waitFor();
  await page.waitForFunction(() => document.querySelector('[data-personal-app-state] iframe')?.style.height !== "320px");
  assert.equal(await app.getByLabel("Name or email").inputValue(), "Ada");
  await app.getByRole("button", { name: "Find teammate" }).click();
  await app.getByRole("status").filter({ hasText: "Ada Lovelace" }).waitFor();
  await app.getByRole("button", { name: "Preview message" }).click();
  await app.getByRole("status").filter({ hasText: "Nothing was sent" }).waitFor();
  await mkdir("docs/design/personal-apps", { recursive: true });
  for (const theme of ["light", "dark"]) {
    await page.evaluate(theme => document.documentElement.classList.toggle("dark", theme === "dark"), theme);
    await page.waitForTimeout(200);
    await card.screenshot({ path: `docs/design/personal-apps/${theme}.png` });
  }
  await card.getByRole("button", { name: "Revise", exact: true }).click();
  const composer = await page.locator('[contenteditable=true],textarea').evaluateAll(nodes => nodes.map(node => node.value ?? node.innerText).join("\n"));
  assert.match(composer, /Revise the personal app.*app_id: slack-dm/);
  await card.getByRole("button", { name: "Lock version", exact: true }).click();
  await card.getByRole("button", { name: "Version locked", exact: true }).waitFor();
  assert.deepEqual(errors, []);
  console.log("PASS preview samples, read result, write dry-run, Lock, Revise and both themes");

  // A personal view keeps what the person typed and the result it shows when
  // it scrolls past the near-viewport margin and back, again and again.
  const scrollerOf = card => card.evaluateHandle(node => {
    for (let parent = node.parentElement; parent; parent = parent.parentElement) {
      if (parent.scrollHeight > parent.clientHeight + 500 && /(auto|scroll)/.test(getComputedStyle(parent).overflowY)) return parent;
    }
    return document.scrollingElement;
  });
  const farFromViewport = card => card.evaluate(node => {
    const box = node.getBoundingClientRect();
    return box.bottom < -800 || box.top > innerHeight + 800;
  });
  for (const [label, selector] of [["draft card", '[data-personal-app-state="locked"]'], ["saved app card", '[data-personal-app-state="open"]']]) {
    const target = page.locator(selector).first();
    await target.scrollIntoViewIfNeeded();
    const outer = target.locator(":scope > iframe");
    const view = outer.contentFrame().locator("iframe").contentFrame();
    const typed = `UNSENT ${label}: keep this text`;
    await view.getByRole("button", { name: "Find teammate" }).click();
    await view.getByRole("status").filter({ hasText: "Ada Lovelace" }).waitFor();
    await view.getByLabel("Message", { exact: true }).fill(typed);
    await outer.evaluate(node => { node.dataset.smokeMarker = "same frame"; });
    const scroller = await scrollerOf(target);
    for (let crossing = 0; crossing < 3; crossing += 1) {
      const away = await target.evaluate((node, box) => {
        const top = node.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
        return top > box.clientHeight + 1600 ? 0 : box.scrollHeight;
      }, scroller);
      await scroller.evaluate((box, to) => { box.scrollTop = to; }, away);
      await page.waitForTimeout(400);
      assert.ok(await farFromViewport(target), `${label}: scrolled beyond the near margin`);
      await target.scrollIntoViewIfNeeded();
      await page.waitForTimeout(200);
    }
    assert.equal(await outer.getAttribute("data-smoke-marker"), "same frame", `${label}: the view was never unmounted`);
    assert.equal(await view.getByLabel("Message", { exact: true }).inputValue(), typed, `${label}: typed text survives`);
    assert.match(await view.getByRole("status").innerText(), /Ada Lovelace/, `${label}: the shown result survives`);
  }
  console.log("PASS draft and saved app views keep typed text and results across three margin crossings");

  // However many personal views a chat shows, only a few stay mounted off
  // screen. Ten draft cards, far apart, read one after another.
  const crowd = await context.newPage();
  await crowd.goto(base);
  const live = await crowd.evaluate(async () => {
    // The app's own React: the exact module URLs the dev server hands its source.
    const importUrl = async (source, name) => {
      const text = await (await fetch(source)).text();
      return new RegExp(`"(/node_modules/\\.vite/deps/${name}\\.js\\?v=[^"]+)"`).exec(text)[1];
    };
    const React = (await import(await importUrl("/src/components/PersonalAppDraftCall.tsx", "react"))).default;
    const client = await import(await importUrl("/src/main.tsx", "react-dom_client"));
    const createRoot = client.createRoot ?? client.default.createRoot;
    const { PersonalAppDraftCall } = await import("/src/components/PersonalAppDraftCall.tsx");
    const { RETAINED_VIEWS } = await import("/src/mcp-apps/retention.ts");
    const box = document.createElement("div");
    box.style.cssText = "position:fixed;inset:0;z-index:50;overflow-y:auto;padding:24px;background:var(--background)";
    document.body.append(box);
    const output = JSON.stringify({ draftId: "personal-app-demo", contentHash: `sha256:${"a".repeat(64)}` });
    const cards = Array.from({ length: 10 }, (_, index) => React.createElement("div", { key: index, style: { paddingTop: 2400 }, "data-crowd": index },
      React.createElement(PersonalAppDraftCall, { sessionId: "session-1", item: { key: `crowd-${index}`, type: "activity", eventId: index, sequence: index, turn: 1, text: "", status: "completed", data: { name: "mcp__bridge__apps_draft", input: {}, aggregatedOutput: output } } })));
    createRoot(box).render(React.createElement(React.Fragment, null, ...cards, React.createElement("div", { style: { height: 2400 } })));
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const frames = () => box.querySelectorAll('iframe[data-mcp-app^="ui://bridge/personal/"]').length;
    let most = 0;
    for (let index = 0; index < 10; index += 1) {
      for (let attempt = 0; attempt < 50 && !box.querySelector(`[data-crowd="${index}"] [data-personal-app-state]`); attempt += 1) await wait(50);
      box.querySelector(`[data-crowd="${index}"] [data-personal-app-state]`).scrollIntoView({ block: "center" });
      for (let attempt = 0; attempt < 50 && !box.querySelector(`[data-crowd="${index}"] iframe`); attempt += 1) await wait(50);
      await wait(150);
      most = Math.max(most, frames());
    }
    return { most, retained: RETAINED_VIEWS, last: frames() };
  });
  assert.ok(live.most <= live.retained + 2, `at most ${live.retained} offscreen views plus the near ones, saw ${live.most}`);
  assert.ok(live.most < 10, "older views are released");
  console.log(`PASS ten personal views kept at most ${live.most} mounted (bound ${live.retained} offscreen)`);
  await crowd.close();

  // Use the actual production document builder. Route observation sees any
  // request before HTTP; CSP must block it before it reaches this handler.
  const probe = await context.newPage();
  const requests = [];
  probe.on("websocket", socket => { if (socket.url().includes("/preview-leak/")) requests.push(socket.url()); });
  await probe.route("**/preview-leak/**", route => { requests.push(route.request().url()); return route.abort(); });
  await probe.goto(base);
  const report = await probe.evaluate(async () => {
    const { personalViewDocument } = await import("/src/mcp-apps/viewDocument.ts");
    const html = `<style>@import url('/preview-leak/css');body{background:url('/preview-leak/background')}</style>
      <img src="/preview-leak/image"><iframe src="/preview-leak/frame"></iframe>
      <form action="/preview-leak/form"><button>Submit</button></form>
      <script>
      fetch('/preview-leak/fetch').catch(()=>{});
      try{new WebSocket(new URL('/preview-leak/socket',document.baseURI).href.replace(/^http/,'ws'))}catch{}
      try{document.querySelector('form').submit()}catch{}
      try{window.open('/preview-leak/popup')}catch{}
      let parentBlocked=false;try{parent.document.body}catch{parentBlocked=true}
      parent.postMessage({probe:true,parentBlocked},'*');
      setTimeout(()=>location.href='/preview-leak/navigation',20);
      </script>`;
    const frame = document.createElement("iframe");
    frame.sandbox = "allow-scripts";
    const started = new Promise(resolve => {
      const listener = event => {
        if (event.source !== frame.contentWindow || !event.data?.probe) return;
        removeEventListener("message", listener); resolve(event.data);
      };
      addEventListener("message", listener);
      setTimeout(() => resolve(null), 3000);
    });
    document.body.replaceChildren(frame);
    frame.srcdoc = personalViewDocument(html);
    return started;
  });
  assert.deepEqual(report, { probe: true, parentBlocked: true });
  await probe.waitForTimeout(150);
  assert.deepEqual(requests, []);
  assert.equal(context.pages().length, 2, "sandbox must not open a popup");
  console.log("PASS CSP: fetch, WebSocket, CSS, image, frame, form, popup, self-navigation and parent DOM blocked");
} finally {
  await browser.close();
}
