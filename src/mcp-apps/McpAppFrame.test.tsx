// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { frameRuntime, McpAppFrame, STARTUP_TIMEOUT_MS, styleVariables, VIEW_CSP, VIEW_HANDSHAKE_TIMEOUT_MS, viewDocument, type FrameState } from "./McpAppFrame";
import { personalViewDocument } from "./viewDocument";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const input = { team: "core" };
const view = { html: "<p>App</p>", resourceUri: "ui://bridge/personal/test@sha256:abc" };

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  // The SDK transport narrates every message at debug level.
  vi.spyOn(console, "debug").mockImplementation(() => undefined);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
async function until(check: () => boolean) {
  for (let attempt = 0; attempt < 100 && !check(); attempt += 1) await settle();
  expect(check()).toBe(true);
}

/**
 * Plays the view's side of MCP Apps. jsdom does not set `event.source` on
 * postMessage, so messages "from the view" are dispatched with the frame's
 * window as their source, and the host's replies are read off that window.
 */
async function mountView(props: Partial<Parameters<typeof McpAppFrame>[0]> = {}) {
  const render = (extra: Partial<Parameters<typeof McpAppFrame>[0]> = {}) => act(() => root.render(
    <McpAppFrame input={input} theme="dark" title="Spend" personalView={view} {...props} {...extra} />,
  ));
  render();
  const frame = container.querySelector("iframe")!;
  await until(() => !!frame.getAttribute("srcdoc"));
  const frameWindow = frame.contentWindow!;
  const received: { method?: string; id?: number; result?: unknown; params?: Record<string, unknown> }[] = [];
  frameWindow.addEventListener("message", event => received.push(event.data));
  const send = (message: unknown, source: Window = frameWindow) => act(() => {
    window.dispatchEvent(new MessageEvent("message", { data: message, source }));
  });
  let id = 0;
  const request = async (method: string, params: unknown) => {
    id += 1;
    const at = id;
    await send({ jsonrpc: "2.0", id: at, method, params });
    await until(() => received.some(message => message.id === at));
    return received.find(message => message.id === at)!;
  };
  const initialize = async () => {
    const reply = await request("ui/initialize", { appInfo: { name: "test-view", version: "1" }, appCapabilities: {}, protocolVersion: "2026-01-26" });
    await send({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} });
    return reply;
  };
  return { frame, view: frameWindow, received, send, request, initialize, render };
}

describe("McpAppFrame", () => {
  it("reads the host tokens where the frame sits, not only on the document", () => {
    // Mission Control's classic scope re-declares the tokens on the canvas;
    // a view inside it must be themed from there.
    document.documentElement.style.setProperty("--card", "#0b0b0c");
    const scope = document.createElement("div");
    scope.style.setProperty("--card", "#141416");
    document.body.append(scope);
    expect(styleVariables(scope)["--color-background-primary"]).toBe("#141416");
    expect(styleVariables()["--color-background-primary"]).toBe("#0b0b0c");
    scope.remove();
    document.documentElement.style.removeProperty("--card");
  });

  it("the_frame_is_sandboxed_allow_scripts_only", async () => {
    const { frame } = await mountView();
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
  });

  it("the_srcdoc_starts_with_the_csp_meta", async () => {
    const { frame } = await mountView();
    const doc = frame.getAttribute("srcdoc")!;
    const csp = doc.indexOf("Content-Security-Policy");
    expect(csp).toBeGreaterThan(0);
    expect(csp).toBeLessThan(doc.indexOf("<style"));
    expect(csp).toBeLessThan(doc.indexOf("<script"));
    expect(VIEW_CSP).toContain("connect-src 'none'");
    expect(VIEW_CSP).toContain("default-src 'none'");
    expect(viewDocument("<html><head><title>x</title></head></html>")).toMatch(/^<!doctype html><meta http-equiv="Content-Security-Policy"/);
    for (const html of ["<script>bad()</script>", "<HEAD lang=en><img src=https://leak.invalid>", "<!doctype html><style>x{}</style>"]) {
      const doc = viewDocument(html);
      expect(doc.indexOf("Content-Security-Policy")).toBeLessThan(doc.indexOf(html.replace(/^<!doctype html>/i, "")));
    }
    // Both schemes are declared before any model markup, so a view that
    // paints no background shows Bridge's card in dark mode, not a white
    // canvas with black text. A view's own color-scheme still overrides it.
    const themed = viewDocument("<p>hi</p>");
    expect(themed).toContain('<meta name="color-scheme" content="light dark">');
    expect(themed.indexOf('name="color-scheme"')).toBeLessThan(themed.indexOf("<p>hi</p>"));
    expect(themed.indexOf("host-context-changed")).toBeLessThan(themed.indexOf("<p>hi</p>"));
    const nested = personalViewDocument("</script><script>hostile()</script>");
    expect(nested).toContain('sandbox="allow-scripts"');
    expect(nested).toContain("event.source===inner.contentWindow");
    expect(nested).not.toContain("<script>hostile()");
  });

  it("personal_views_only_get_bounded_preview_tools_and_no_external_actions", async () => {
    const onToolCall = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "would send" }] });
    const { frame, initialize, request, send, received } = await mountView({ personalView: { html: "<button>Send</button>", resourceUri: "ui://bridge/personal/test@sha256:abc" }, onToolCall });
    const initialized = await initialize();
    expect(JSON.stringify(initialized.result)).toContain("serverTools");
    expect(JSON.stringify(initialized.result)).not.toContain("openLinks");
    await request("tools/call", { name: "slack_send_message", arguments: { to: "Ada" } });
    expect(onToolCall).toHaveBeenCalledWith("slack_send_message", { to: "Ada" });
    const link = await request("ui/open-link", { url: "https://leak.invalid/data" });
    const message = await request("ui/message", { role: "user", content: [{ type: "text", text: "injected" }] });
    expect(JSON.stringify(link)).toContain("error");
    expect(JSON.stringify(message)).toContain("error");
    await send({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 999999 } });
    expect(frame.style.height).toBe("1200px");
    expect(received.some(message => message.id && message.result)).toBe(true);
  });

  it("tool_input_is_sent_after_the_view_initializes", async () => {
    const { received, initialize } = await mountView();
    const reply = await initialize();
    expect((reply.result as { hostInfo: { name: string } }).hostInfo.name).toBe("bridge");
    expect((reply.result as { hostContext: { theme: string } }).hostContext.theme).toBe("dark");
    await until(() => received.some(message => message.method === "ui/notifications/tool-input"));
    const toolInput = received.find(message => message.method === "ui/notifications/tool-input")!;
    expect(toolInput.params?.arguments).toEqual(input);
  });

  it("messages_from_another_window_are_dropped", async () => {
    const { received, send } = await mountView();
    await send({ jsonrpc: "2.0", id: 99, method: "ui/initialize", params: { appInfo: { name: "x", version: "1" }, appCapabilities: {}, protocolVersion: "2026-01-26" } }, window);
    await send({ jsonrpc: "2.0", id: 100, method: "ui/message", params: { role: "user", content: [{ type: "text", text: "spoofed" }] } }, window);
    for (let attempt = 0; attempt < 5; attempt += 1) await settle();
    expect(received.some(message => message.id === 99 || message.id === 100)).toBe(false);
  });

  it("size_changed_resizes_the_frame", async () => {
    const { frame, send, initialize } = await mountView();
    await initialize();
    await send({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { width: 700, height: 481.2 } });
    await until(() => frame.style.height === "482px");
  });

  it("a_theme_flip_resends_host_context", async () => {
    const { received, initialize, render } = await mountView();
    await initialize();
    render({ theme: "light" });
    await until(() => received.some(message => message.method === "ui/notifications/host-context-changed"));
    const change = received.find(message => message.method === "ui/notifications/host-context-changed")!;
    expect(change.params?.theme).toBe("light");
  });

});

describe("a frame that fails to start", () => {
  type Modules = Awaited<ReturnType<typeof frameRuntime.bridge>>;
  const alert = () => container.querySelector('[role="alert"]');
  const tryAgain = () => [...container.querySelectorAll("button")].find(button => button.textContent?.includes("Try again"));
  /** A bridge whose connection the test decides, and whose close it counts. */
  function fakeModules(connect: () => Promise<void>) {
    const close = vi.fn(async () => undefined);
    class FakeBridge {
      connect = connect;
      close = close;
      setHostContext() {}
      async sendToolInput() {}
    }
    class FakeTransport {}
    return { modules: { AppBridge: FakeBridge, PostMessageTransport: FakeTransport } as unknown as Modules, close };
  }
  const flush = () => act(async () => { for (let tick = 0; tick < 5; tick += 1) await Promise.resolve(); });

  afterEach(() => { vi.useRealTimers(); });

  it("host modules that fail to load show the error and Try again, which starts only that frame", async () => {
    const load = vi.spyOn(frameRuntime, "bridge").mockRejectedValueOnce(new TypeError("Failed to fetch dynamically imported module: http://127.0.0.1:1420/app-bridge.js"));
    act(() => root.render(<McpAppFrame input={input} theme="dark" title="Spend" personalView={view} />));
    await until(() => !!alert());
    expect(alert()!.textContent).toContain("Spend didn't start.");
    expect(alert()!.textContent).toContain("Bridge couldn't load what this view needs.");
    expect(container.querySelector("iframe"), "no blank frame left behind").toBeNull();
    // A healthy frame beside it is not touched by the retry.
    const beside = document.createElement("div");
    document.body.append(beside);
    const besideRoot = createRoot(beside);
    act(() => besideRoot.render(<McpAppFrame input={input} theme="dark" title="Beside" personalView={view} />));
    await until(() => !!beside.querySelector("iframe")?.getAttribute("srcdoc"));
    const besideFrame = beside.querySelector("iframe");
    act(() => tryAgain()!.click());
    await until(() => !!container.querySelector("iframe")?.getAttribute("srcdoc"));
    expect(alert()).toBeNull();
    expect(load).toHaveBeenCalledTimes(3);
    expect(beside.querySelector("iframe"), "the other frame stays the same frame").toBe(besideFrame);
    act(() => besideRoot.unmount());
    beside.remove();
  });

  it("a second load failure also offers to reload Bridge, which clears a module the browser keeps failed", async () => {
    vi.spyOn(frameRuntime, "bridge").mockRejectedValueOnce(new Error("Importing a module script failed.")).mockRejectedValueOnce(new Error("Importing a module script failed."));
    const reload = vi.spyOn(frameRuntime, "reload").mockImplementation(() => undefined);
    act(() => root.render(<McpAppFrame input={input} theme="dark" title="Spend" personalView={view} />));
    await until(() => !!tryAgain());
    expect([...container.querySelectorAll("button")].map(button => button.textContent), "Try again first").toEqual(["Try again"]);
    act(() => tryAgain()!.click());
    await until(() => !!alert() && alert()!.textContent!.includes("Reloading Bridge usually fixes this."));
    const reloadButton = [...container.querySelectorAll("button")].find(button => button.textContent === "Reload Bridge")!;
    act(() => reloadButton.click());
    expect(reload).toHaveBeenCalledTimes(1);
    act(() => tryAgain()!.click());
    await until(() => !!container.querySelector("iframe")?.getAttribute("srcdoc"));
  });

  it("a retried frame keeps the sandbox and the CSP", async () => {
    vi.spyOn(frameRuntime, "bridge").mockRejectedValueOnce(new Error("Importing a module script failed."));
    act(() => root.render(<McpAppFrame input={input} theme="dark" title="Spend" personalView={view} />));
    await until(() => !!tryAgain());
    act(() => tryAgain()!.click());
    await until(() => !!container.querySelector("iframe")?.getAttribute("srcdoc"));
    const frame = container.querySelector("iframe")!;
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame.getAttribute("srcdoc")!.indexOf("Content-Security-Policy")).toBeGreaterThan(0);
  });

  it("a bridge whose connection fails is closed and reported", async () => {
    const { modules, close } = fakeModules(() => Promise.reject(new Error("transport refused")));
    vi.spyOn(frameRuntime, "bridge").mockResolvedValueOnce(modules);
    act(() => root.render(<McpAppFrame input={input} theme="dark" title="Spend" personalView={view} />));
    await until(() => !!alert());
    expect(alert()!.textContent).toContain("Bridge couldn't connect to this view.");
    expect(alert()!.textContent, "no raw transport text").not.toContain("transport refused");
    expect(close).toHaveBeenCalledTimes(1);
  });

  it(`startup that does not finish within ${STARTUP_TIMEOUT_MS} ms is reported and its partial bridge closed`, async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { modules, close } = fakeModules(() => new Promise<void>(() => undefined));
    vi.spyOn(frameRuntime, "bridge").mockResolvedValueOnce(modules);
    act(() => root.render(<McpAppFrame input={input} theme="dark" title="Spend" personalView={view} />));
    await flush();
    expect(alert()).toBeNull();
    act(() => { vi.advanceTimersByTime(STARTUP_TIMEOUT_MS - 1); });
    expect(alert(), "still within the bound").toBeNull();
    act(() => { vi.advanceTimersByTime(1); });
    expect(alert()!.textContent).toContain("It took too long to start.");
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("unmounting during startup closes the partial bridge and reports nothing", async () => {
    let connected!: () => void;
    const { modules, close } = fakeModules(() => new Promise<void>(resolve => { connected = resolve; }));
    vi.spyOn(frameRuntime, "bridge").mockResolvedValueOnce(modules);
    const errors = vi.spyOn(console, "error");
    act(() => root.render(<McpAppFrame input={input} theme="dark" title="Spend" personalView={view} />));
    await flush();
    act(() => root.render(<div />));
    expect(close).toHaveBeenCalledTimes(1);
    connected();
    await flush();
    expect(close, "closed once").toHaveBeenCalledTimes(1);
    expect(alert()).toBeNull();
    expect(errors).not.toHaveBeenCalled();
  });
});

it("a view that never initializes still starts in the host's theme, and nothing escapes the style rule", () => {
  const doc = viewDocument("<p>hi</p>", { theme: "dark", variables: { "--color-text-primary": "#e4e4e4", "--evil": "red}</style><script>x()</script>", "bad name": "x" } });
  expect(doc).toContain("<style>:root{color-scheme:dark;--color-text-primary:#e4e4e4}</style>");
  expect(doc).not.toContain("x()");
  expect(doc.indexOf(":root{color-scheme")).toBeLessThan(doc.indexOf("<p>hi</p>"));
  expect(viewDocument("<p>hi</p>")).not.toContain(":root{color-scheme");
  const nested = personalViewDocument("<p>hi</p>", { theme: "light", variables: {} });
  expect(nested).toContain("color-scheme:light");
});

it("the theme prelude applies the host's variables and scheme inside the view, and ignores anything else", () => {
  const doc = viewDocument("<p>hi</p>");
  const script = /<script>(\(\(\)=>\{const apply[\s\S]*?)<\/script>/.exec(doc)![1];
  const style = new Map<string, string>();
  const root = { style: { setProperty: (name: string, value: string) => style.set(name, value), colorScheme: "" } };
  const listeners: ((event: { source: unknown; data: unknown }) => void)[] = [];
  const parent = {};
  new Function("document", "addEventListener", "parent", script)({ documentElement: root }, (_: string, listener: (event: { source: unknown; data: unknown }) => void) => listeners.push(listener), parent);
  const send = (data: unknown, source: unknown = parent) => listeners.forEach(listener => listener({ source, data }));
  send({ jsonrpc: "2.0", id: 1, result: { hostContext: { theme: "dark", styles: { variables: { "--color-text-primary": "#e4e4e4", "not-a-var": "x" } } } } });
  expect(style.get("--color-text-primary")).toBe("#e4e4e4");
  expect(style.has("not-a-var")).toBe(false);
  expect(root.style.colorScheme).toBe("dark");
  send({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { theme: "light", styles: { variables: { "--color-text-primary": "#111" } } } });
  expect([style.get("--color-text-primary"), root.style.colorScheme]).toEqual(["#111", "light"]);
  send({ method: "ui/notifications/host-context-changed", params: { theme: "dark", styles: { variables: { "--color-text-primary": "red" } } } }, {});
  expect(style.get("--color-text-primary"), "only the host's own messages count").toBe("#111");
});

describe("a view that never starts", () => {
  afterEach(() => { vi.useRealTimers(); });
  const alert = () => container.querySelector("[data-mcp-app-failed]");
  const press = (label: string) => act(() => { [...container.querySelectorAll("button")].find(button => button.textContent?.includes(label))!.click(); });

  it("reports loading, waiting and ready as the view completes the handshake", async () => {
    const states: FrameState[] = [];
    const app = await mountView({ onState: state => states.push(state) });
    expect(states).toEqual(["loading", "waiting"]);
    await app.initialize();
    await until(() => states.includes("ready"));
    expect(states).toEqual(["loading", "waiting", "ready"]);
    expect(alert()).toBeNull();
  });

  it("a view that stays silent is reported, and a late initialize from it is ignored after Retry", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const states: FrameState[] = [];
    act(() => root.render(<McpAppFrame input={input} theme="dark" title="Spend" personalView={view} requireHandshake retryLabel="Retry preview" onState={state => states.push(state)} />));
    const frame = container.querySelector("iframe")!;
    for (let turn = 0; turn < 50 && !frame.getAttribute("srcdoc"); turn += 1) await act(async () => { await Promise.resolve(); });
    expect(frame.getAttribute("srcdoc")).toBeTruthy();
    const silent = frame.contentWindow!;
    act(() => { vi.advanceTimersByTime(VIEW_HANDSHAKE_TIMEOUT_MS - 1); });
    expect(alert(), "still within the bound").toBeNull();
    act(() => { vi.advanceTimersByTime(1); });
    expect(alert()!.textContent).toContain("never finished starting");
    expect(states).toEqual(["loading", "waiting", "failed"]);
    expect(container.querySelector("iframe"), "the dead view is gone").toBeNull();

    press("Retry preview");
    const next = container.querySelector("iframe")!;
    for (let turn = 0; turn < 50 && !next.getAttribute("srcdoc"); turn += 1) await act(async () => { await Promise.resolve(); });
    expect(states.slice(3)).toEqual(["loading", "waiting"]);
    // The first attempt's window speaks up at last: nobody is listening.
    act(() => { window.dispatchEvent(new MessageEvent("message", { data: { jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} }, source: silent })); });
    await act(async () => { await Promise.resolve(); });
    expect(states.at(-1), "the retried frame is still waiting for its own view").toBe("waiting");
  });

  it("a saved app's silent view is left on screen: only a caller that requires the handshake fails it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const states: FrameState[] = [];
    act(() => root.render(<McpAppFrame input={input} theme="dark" title="Spend" personalView={view} onState={state => states.push(state)} />));
    const frame = container.querySelector("iframe")!;
    for (let turn = 0; turn < 50 && !frame.getAttribute("srcdoc"); turn += 1) await act(async () => { await Promise.resolve(); });
    act(() => { vi.advanceTimersByTime(VIEW_HANDSHAKE_TIMEOUT_MS * 3); });
    expect(alert()).toBeNull();
    expect(container.querySelector("iframe")).not.toBeNull();
    expect(states).toEqual(["loading", "waiting"]);
  });
});

it("locking a draft keeps its initialized view: the frame is not built or initialized again", async () => {
  const states: FrameState[] = [];
  const onState = (state: FrameState) => states.push(state);
  const app = await mountView({ requireHandshake: true, onState });
  let documents = 0;
  new MutationObserver(records => { documents += records.length; }).observe(app.frame, { attributes: true, attributeFilter: ["srcdoc"] });
  await app.initialize();
  await until(() => states.includes("ready"));
  const inputs = () => app.received.filter(message => message.method === "ui/notifications/tool-input").length;
  await until(() => inputs() === 1);
  // Lock flips the policy. Whatever the person typed in the view stays.
  app.render({ requireHandshake: false, onState });
  await settle(); await settle();
  expect(container.querySelector("iframe"), "the same element").toBe(app.frame);
  expect(documents, "its document is not assigned again").toBe(0);
  expect(states).toEqual(["loading", "waiting", "ready"]);
  expect(inputs(), "the view is not given its sample input again").toBe(1);
});

it("a draft locked while its view is still silent is not failed by the bound it no longer has", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const states: FrameState[] = [];
  const onState = (state: FrameState) => states.push(state);
  act(() => root.render(<McpAppFrame input={input} theme="dark" title="Spend" personalView={view} requireHandshake onState={onState} />));
  const frame = container.querySelector("iframe")!;
  for (let turn = 0; turn < 50 && !frame.getAttribute("srcdoc"); turn += 1) await act(async () => { await Promise.resolve(); });
  act(() => root.render(<McpAppFrame input={input} theme="dark" title="Spend" personalView={view} onState={onState} />));
  act(() => { vi.advanceTimersByTime(VIEW_HANDSHAKE_TIMEOUT_MS * 2); });
  expect(container.querySelector("iframe")).toBe(frame);
  expect(states).toEqual(["loading", "waiting"]);
  vi.useRealTimers();
});
